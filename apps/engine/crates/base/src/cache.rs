use rustc_hash::FxHashMap;
use std::{borrow::Borrow, hash::Hash};

/// A least-recently-used cache bounded by total weight, usually bytes.
///
/// Not synchronized; the owner decides on the lock. Eviction scans for the
/// oldest entry, which is cheap at the few hundred entries these caches hold.
pub struct Weighted<K, V> {
    entries: FxHashMap<K, Entry<V>>,
    limit: usize,
    used: usize,
    clock: u64,
}

struct Entry<V> {
    value: V,
    weight: usize,
    touched: u64,
}

impl<K: Hash + Eq + Clone, V> Weighted<K, V> {
    pub fn new(limit: usize) -> Self {
        Self { entries: FxHashMap::default(), limit, used: 0, clock: 0 }
    }
    pub fn get<Q: Hash + Eq + ?Sized>(&mut self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
    {
        self.clock += 1;
        let clock = self.clock;
        self.entries.get_mut(key).map(|entry| {
            entry.touched = clock;
            &entry.value
        })
    }
    /// Values heavier than the whole cache are not kept.
    pub fn insert(&mut self, key: K, value: V, weight: usize) {
        self.remove(&key);
        if weight > self.limit {
            return;
        }
        while self.used + weight > self.limit {
            let oldest = self.entries.iter().min_by_key(|(_, e)| e.touched).map(|(k, _)| k.clone());
            match oldest {
                Some(oldest) => drop(self.remove(&oldest)),
                None => break,
            }
        }
        self.clock += 1;
        self.used += weight;
        self.entries.insert(key, Entry { value, weight, touched: self.clock });
    }
    pub fn remove<Q: Hash + Eq + ?Sized>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
    {
        self.entries.remove(key).map(|entry| {
            self.used -= entry.weight;
            entry.value
        })
    }
    pub fn retain(&mut self, mut keep: impl FnMut(&K, &V) -> bool) {
        let used = &mut self.used;
        self.entries.retain(|key, entry| {
            let kept = keep(key, &entry.value);
            if !kept {
                *used -= entry.weight;
            }
            kept
        });
    }
    pub fn clear(&mut self) {
        self.entries = FxHashMap::default();
        self.used = 0;
    }
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub fn weight(&self) -> usize {
        self.used
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evicts_the_least_recently_used_to_stay_within_weight() {
        let mut cache = Weighted::new(10);
        cache.insert("a", 1, 4);
        cache.insert("b", 2, 4);
        assert_eq!(cache.get("a"), Some(&1));
        cache.insert("c", 3, 4);
        assert_eq!(["a", "b", "c"].map(|key| cache.get(key).copied()), [Some(1), None, Some(3)]);
        assert_eq!(cache.weight(), 8);
        cache.insert("huge", 9, 11);
        assert_eq!(cache.get("huge"), None);
        assert_eq!(cache.len(), 2);
        cache.insert("a", 5, 1);
        assert_eq!(cache.weight(), 5);
    }
}
