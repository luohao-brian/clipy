//! Keeps the dictionary the same on every app the user signs in to: the Mac
//! and Windows apps and the Clipy keyboard on iPhone and Android all read
//! and write the account's copy at `/api/me/dictionary`
//! (`lib/dictionary/entries.ts`, `app/api/me/dictionary/route.ts`).
//!
//! Only words and their "sounds like" spellings travel. Learning
//! suggestions, dismissed pairs, the learning switch and names from the
//! screen stay on this computer. Clipy Local has no account and never
//! syncs: everything that talks to Clipy is in the `cloud` module below.
//!
//! Kept locally, beside the list (settings.json):
//! - `transcription_dictionary_synced`: the account and the server stamp
//!   (`updatedAt`) the local list was last in step with. Absent: this
//!   install never synced for that account.
//! - `transcription_dictionary_dirty`: local edits not yet on the server.
//!
//! The rules, the same on every client:
//! 1. First sync for this account: read the server, merge in what this
//!    computer holds, save with the server's stamp as base, adopt the answer.
//!    A computer that never stored a list (only the built-in "Clipy" entry)
//!    takes the server's list as it is, so an account that removed Clipy
//!    does not get it back from a new install.
//! 2. Local edits waiting: save them with the stamp they started from. A
//!    409 (another device saved first) merges its list with ours and saves
//!    once more.
//! 3. Nothing waiting: read the server and adopt its list when the stamp
//!    moved.
//!
//! Runs on a background task after launch, sign-in and every change, never
//! on the capture path; a failure is logged and tried again at the next
//! change, launch or periodic refresh. Signing out keeps the local list.

// The merge rules are pure and tested in both editions; only the official
// app calls them.
#![allow(dead_code)]

use std::collections::HashMap;

use super::rules::{self, Entry};

/// The account and server stamp the local list was last in step with.
pub(crate) const SYNCED_KEY: &str = "transcription_dictionary_synced";
/// True while local edits have not reached the server.
pub(crate) const DIRTY_KEY: &str = "transcription_dictionary_dirty";

/// Where the local list stands against the server, for one account.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Synced {
    pub user_id: String,
    /// The server's `updatedAt`; `None` when the account had never saved.
    pub updated_at: Option<String>,
}

/// What one sync round does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Plan {
    /// No record at all on this computer: read, merge, save, adopt.
    First,
    /// The last sync was for another account: read this account's list and
    /// adopt it as it is, never pushing the previous account's words.
    Switch,
    /// Local edits waiting: save them on top of `base`.
    Push { base: Option<String> },
    /// In step: read, and adopt if the stamp is not `known`.
    Pull { known: Option<String> },
}

pub(crate) fn plan(synced: Option<&Synced>, user_id: &str, dirty: bool) -> Plan {
    match synced {
        Some(record) if record.user_id == user_id => {
            if dirty {
                Plan::Push {
                    base: record.updated_at.clone(),
                }
            } else {
                Plan::Pull {
                    known: record.updated_at.clone(),
                }
            }
        }
        Some(_) => Plan::Switch,
        None => Plan::First,
    }
}

const MAX_SERVER_ENTRIES: usize = 200;
const MAX_SERVER_CHARS: usize = 64;
const MAX_SERVER_ALIASES: usize = 8;

fn tidy(value: &str) -> Option<String> {
    let text = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() || text.chars().count() > MAX_SERVER_CHARS {
        return None;
    }
    Some(text)
}

/// The server's `normalizeDictionary`: whitespace tidied, words over the
/// limit dropped, one entry per word (case-insensitive, the first wins and
/// later spellings join it), spellings that equal their word or repeat
/// dropped, at most 200 entries and 8 spellings. Order kept.
pub(crate) fn normalize(entries: &[Entry]) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut seen: Vec<Vec<String>> = Vec::new();
    for raw in entries {
        let Some(word) = tidy(&raw.word) else { continue };
        let key = word.to_lowercase();
        let at = match index.get(&key) {
            Some(&at) => at,
            None => {
                if out.len() >= MAX_SERVER_ENTRIES {
                    continue;
                }
                out.push(Entry {
                    word,
                    sounds_like: Vec::new(),
                });
                seen.push(vec![key.clone()]);
                index.insert(key, out.len() - 1);
                out.len() - 1
            }
        };
        for alias in &raw.sounds_like {
            let Some(alias) = tidy(alias) else { continue };
            if out[at].sounds_like.len() >= MAX_SERVER_ALIASES {
                continue;
            }
            let alias_key = alias.to_lowercase();
            if seen[at].contains(&alias_key) {
                continue;
            }
            seen[at].push(alias_key);
            out[at].sounds_like.push(alias);
        }
    }
    out
}

/// Two lists made one, as `mergeDictionaries` does on the server: the
/// server's entries in their order, then the local words the server lacks;
/// a word in both keeps the server's spelling and gains the local
/// "sounds like" spellings.
pub(crate) fn merge(server: &[Entry], local: &[Entry]) -> Vec<Entry> {
    let mut both = server.to_vec();
    both.extend_from_slice(local);
    normalize(&both)
}

/// A list from the server made fit for this computer. The server is more
/// lenient than `rules::clean` (it allows one spelling under two words, or a
/// word that is also another word's spelling), so whatever `clean` refuses
/// is left out, one entry or spelling at a time, and the rest is kept.
pub(crate) fn adoptable(entries: Vec<Entry>) -> Vec<Entry> {
    if let Ok(cleaned) = rules::clean(entries.clone()) {
        return cleaned;
    }
    let mut kept: Vec<Entry> = Vec::new();
    for entry in entries {
        if kept.len() >= rules::MAX_ENTRIES {
            break;
        }
        let bare = Entry {
            word: entry.word.clone(),
            sounds_like: Vec::new(),
        };
        let mut with_word = kept.clone();
        with_word.push(bare);
        let Ok(mut accepted) = rules::clean(with_word) else {
            continue;
        };
        for alias in &entry.sounds_like {
            let mut attempt = accepted.clone();
            let key = folded(&entry.word);
            if let Some(owner) = attempt.iter_mut().find(|e| folded(&e.word) == key) {
                owner.sounds_like.push(alias.clone());
            }
            if let Ok(cleaned) = rules::clean(attempt) {
                accepted = cleaned;
            }
        }
        kept = accepted;
    }
    kept
}

fn folded(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Whether two lists say the same thing (same words, spellings and order).
pub(crate) fn same(a: &[Entry], b: &[Entry]) -> bool {
    a == b
}

/// No account, nothing to sync.
pub(crate) fn request() {}

pub(crate) fn request_refresh() {}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(word: &str, aliases: &[&str]) -> Entry {
        Entry {
            word: word.into(),
            sounds_like: aliases.iter().map(|a| a.to_string()).collect(),
        }
    }

    fn synced(user: &str, at: Option<&str>) -> Synced {
        Synced {
            user_id: user.into(),
            updated_at: at.map(str::to_string),
        }
    }

    #[test]
    fn plan_follows_the_rules() {
        assert_eq!(plan(None, "u1", false), Plan::First);
        assert_eq!(plan(None, "u1", true), Plan::First);
        // Another account's record: take that account's list, never merge
        // the previous account's words into it.
        assert_eq!(plan(Some(&synced("u2", Some("t"))), "u1", true), Plan::Switch);
        assert_eq!(plan(Some(&synced("u2", None)), "u1", false), Plan::Switch);
        assert_eq!(
            plan(Some(&synced("u1", Some("t"))), "u1", true),
            Plan::Push {
                base: Some("t".into())
            }
        );
        assert_eq!(
            plan(Some(&synced("u1", None)), "u1", true),
            Plan::Push { base: None }
        );
        assert_eq!(
            plan(Some(&synced("u1", Some("t"))), "u1", false),
            Plan::Pull {
                known: Some("t".into())
            }
        );
    }

    #[test]
    fn merge_keeps_server_order_then_new_local_words() {
        let server = vec![e("Clipy", &["Clippy"]), e("Codasera", &[])];
        let local = vec![e("codasera", &["code sera"]), e("Priya", &[]), e("clipy", &[])];
        assert_eq!(
            merge(&server, &local),
            vec![
                e("Clipy", &["Clippy"]),
                e("Codasera", &["code sera"]),
                e("Priya", &[]),
            ]
        );
    }

    #[test]
    fn merge_matches_the_server_normalizer() {
        let long = "x".repeat(65);
        let server = vec![e("  Salus   Blink ", &["salus blink", "Sales Blink", "sales blink"])];
        let local = vec![e(&long, &[]), e("Ok", &[&long, "", "OK", "okay"])];
        assert_eq!(
            merge(&server, &local),
            vec![e("Salus Blink", &["Sales Blink"]), e("Ok", &["okay"])]
        );
    }

    #[test]
    fn merge_caps_entries_and_aliases() {
        let many: Vec<Entry> = (0..250).map(|i| e(&format!("w{i}"), &[])).collect();
        assert_eq!(merge(&[], &many).len(), 200);
        let aliases: Vec<String> = (0..12).map(|i| format!("a{i}")).collect();
        let refs: Vec<&str> = aliases.iter().map(String::as_str).collect();
        assert_eq!(merge(&[e("w", &refs)], &[])[0].sounds_like.len(), 8);
    }

    #[test]
    fn adoptable_keeps_what_clean_accepts() {
        // The server allows one spelling under two words; this computer
        // does not, so the second one is left out.
        let list = vec![
            e("Clipy", &["Clippy"]),
            e("Clipper", &["Clippy", "clip her"]),
            e("Clippy", &[]),
            e("!!!", &[]),
            e("Priya", &[]),
        ];
        assert_eq!(
            adoptable(list),
            vec![
                e("Clipy", &["Clippy"]),
                e("Clipper", &["clip her"]),
                e("Priya", &[]),
            ]
        );
    }

    #[test]
    fn adoptable_leaves_a_clean_list_alone() {
        let list = vec![e("Clipy", &["Clippy"]), e("Codasera", &["code sera"])];
        assert_eq!(adoptable(list.clone()), list);
    }
}
