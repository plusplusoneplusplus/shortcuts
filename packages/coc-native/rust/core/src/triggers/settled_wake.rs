//! Which wake-up of a PR's owner thread runs now that the PR merged or
//! closed, and the note it runs with. coc keeps the wake-up store, the
//! executor and the agent-wake-up filter; it parses `firesAt` with `Date`
//! rules before it crosses.

use crate::schedules::iso_from_ms;

/// An agent wake-up of the owner thread.
#[derive(Clone, Debug, PartialEq)]
pub struct WakeCandidate {
    pub id: String,
    pub status: String,
    pub fires_at: String,
    /// `Date.parse(firesAt)`; NaN when it does not parse.
    pub fires_at_ms: f64,
}

/// The wake-up to run now and its note.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettledWake {
    pub id: String,
    pub note: String,
}

/// The earliest pending wake-up (ties and unparsable times in the order
/// `Array.prototype.sort` leaves them) and the note saying why it runs now.
pub fn pr_settled_wake(
    candidates: &[WakeCandidate],
    status: &str,
    pr_number: &str,
) -> Option<SettledWake> {
    let mut pending: Vec<&WakeCandidate> =
        candidates.iter().filter(|wakeup| wakeup.status == "pending").collect();
    v8_sort(&mut pending, |a, b| a.fires_at_ms - b.fires_at_ms);
    let next = pending.first()?;
    let note = format!(
        "PR #{pr_number} was {status}, so this wake-up (set for {}) runs now.",
        format_utc(next)
    );
    Some(SettledWake { id: next.id.clone(), note })
}

/// `HH:MM UTC` of the wake-up's time, or its text when it does not parse.
fn format_utc(wakeup: &WakeCandidate) -> String {
    match iso_from_ms(wakeup.fires_at_ms) {
        Ok(iso) => format!("{} UTC", iso.get(11..16).unwrap_or_default()),
        Err(_) => wakeup.fires_at.clone(),
    }
}

/// V8's `Array.prototype.sort` for arrays under 64 elements (one run made by
/// `CountAndMakeRun`, then binary insertion), so a comparator that answers
/// NaN (taken as 0, which makes it inconsistent) orders exactly as Node does. Longer arrays use the same steps, which
/// agree with V8 for every consistent comparator.
fn v8_sort<T: Copy>(items: &mut [T], compare_fn: impl Fn(&T, &T) -> f64) {
    // `SortCompare`: a NaN answer counts as +0.
    let compare = |a: &T, b: &T| {
        let order = compare_fn(a, b);
        if order.is_nan() {
            0.0
        } else {
            order
        }
    };
    let length = items.len();
    if length < 2 {
        return;
    }
    // CountAndMakeRun(0, length).
    let mut run = 2;
    let descending = compare(&items[1], &items[0]) < 0.0;
    let mut previous = items[1];
    for &current in &items[2..] {
        let order = compare(&current, &previous);
        if descending {
            if order >= 0.0 {
                break;
            }
        } else if order < 0.0 {
            break;
        }
        previous = current;
        run += 1;
    }
    if descending {
        items[..run].reverse();
    }
    // BinaryInsertionSort(0, run, length).
    for start in run..length {
        let pivot = items[start];
        let (mut left, mut right) = (0, start);
        while left < right {
            let mid = left + ((right - left) >> 1);
            if compare(&pivot, &items[mid]) < 0.0 {
                right = mid;
            } else {
                left = mid + 1;
            }
        }
        items.copy_within(left..start, left + 1);
        items[left] = pivot;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_like_v8_for_consistent_comparators() {
        let mut values = vec![5.0, 1.0, 4.0, 1.0, 3.0, 9.0, 0.0];
        v8_sort(&mut values, |a, b| a - b);
        assert_eq!(values, vec![0.0, 1.0, 1.0, 3.0, 4.0, 5.0, 9.0]);
        let mut descending = vec![3.0, 2.0, 1.0];
        v8_sort(&mut descending, |a, b| a - b);
        assert_eq!(descending, vec![1.0, 2.0, 3.0]);
    }
}
