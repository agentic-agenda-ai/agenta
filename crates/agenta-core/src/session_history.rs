use agenta_protocol::{SessionEvent, SessionEventKind};

pub fn rewind_range(event: &SessionEvent) -> Option<(i64, i64)> {
    if event.kind != SessionEventKind::Notice {
        return None;
    }
    let range = event.data.as_ref()?.get("historyRewind")?;
    let after_seq = range.get("afterSeq")?.as_i64()?;
    let before_seq = range.get("beforeSeq")?.as_i64()?;
    (0 <= after_seq && after_seq < before_seq && before_seq < event.seq)
        .then_some((after_seq, before_seq))
}

/// Project the complete audit stream for one session. Apply cursor limits
/// after projection because a newer marker can hide earlier events.
pub fn visible_events(events: &[SessionEvent]) -> Vec<&SessionEvent> {
    let mut ranges: Vec<_> = events.iter().filter_map(rewind_range).collect();
    ranges.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (after, before) in ranges {
        if let Some(previous) = merged.last_mut().filter(|previous| after <= previous.1) {
            previous.1 = previous.1.max(before);
        } else {
            merged.push((after, before));
        }
    }
    events
        .iter()
        .filter(|event| {
            let later = merged.partition_point(|&(after, _)| after < event.seq);
            (later == 0 || event.seq > merged[later - 1].1) && rewind_range(event).is_none()
        })
        .collect()
}
