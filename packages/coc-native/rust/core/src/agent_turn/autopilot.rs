//! Autopilot no-progress decision.
//!
//! In Autopilot mode the Copilot runtime re-prompts the model ("continue")
//! each time a turn ends without `task_complete`. A thread waiting on someone
//! else cannot make progress, so each nudge only repeats "Waiting for ..." and
//! re-sends the whole context. This watches one request's events: once a
//! continuation ends with no tool call, further continuations are switched off
//! for the rest of the request. A nudge that leads to a tool call keeps them on.
//! The caller switches them off (and back on at the next request); this only
//! decides when.

/// The parts of one session event the decision reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutopilotEvent {
    /// `user.message`; `continuation` is `data.isAutopilotContinuation === true`.
    UserMessage { continuation: bool },
    /// `tool.execution_start`.
    ToolStart,
    /// `assistant.message`; whether `data.toolRequests` is a non-empty array.
    AssistantMessage { tool_requests: bool },
    /// Any other event type.
    Other,
}

/// Why continuations were switched off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutopilotStop {
    /// A second nudge right after one that did nothing.
    RepeatContinuation,
    /// A nudged turn answered with text only.
    TextOnlyContinuation,
}

impl AutopilotStop {
    pub fn as_str(self) -> &'static str {
        match self {
            AutopilotStop::RepeatContinuation => "repeat-continuation",
            AutopilotStop::TextOnlyContinuation => "text-only-continuation",
        }
    }
}

/// One request's progress tracking.
#[derive(Debug, Clone, Default)]
pub struct AutopilotProgress {
    in_continuation: bool,
    continuation_used_tools: bool,
    stopped: bool,
    continuations: u32,
}

impl AutopilotProgress {
    pub fn new() -> Self {
        Self::default()
    }

    /// How many continuations this request has seen.
    pub fn continuations(&self) -> u32 {
        self.continuations
    }

    pub fn stopped(&self) -> bool {
        self.stopped
    }

    /// Feed one event. `sub_agent` is true when the event carries a
    /// `parentToolCallId` (a sub-agent's event: only its tool starts count as
    /// progress). Returns the reason the first time continuations must stop.
    pub fn observe(&mut self, event: AutopilotEvent, sub_agent: bool) -> Option<AutopilotStop> {
        if sub_agent {
            if event == AutopilotEvent::ToolStart {
                self.continuation_used_tools = true;
            }
            return None;
        }
        let stop = match event {
            AutopilotEvent::UserMessage { continuation } => {
                let mut stop = None;
                if continuation {
                    if self.in_continuation && !self.continuation_used_tools {
                        stop = Some(AutopilotStop::RepeatContinuation);
                    }
                    self.in_continuation = true;
                    self.continuations += 1;
                } else {
                    self.in_continuation = false;
                }
                self.continuation_used_tools = false;
                stop
            }
            AutopilotEvent::ToolStart => {
                self.continuation_used_tools = true;
                None
            }
            AutopilotEvent::AssistantMessage { tool_requests } => {
                if tool_requests {
                    self.continuation_used_tools = true;
                    None
                } else if self.in_continuation && !self.continuation_used_tools {
                    Some(AutopilotStop::TextOnlyContinuation)
                } else {
                    None
                }
            }
            AutopilotEvent::Other => None,
        };
        match stop {
            Some(reason) if !self.stopped => {
                self.stopped = true;
                Some(reason)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::AutopilotEvent::*;
    use super::*;

    fn run(events: &[(AutopilotEvent, bool)]) -> Vec<Option<AutopilotStop>> {
        let mut p = AutopilotProgress::new();
        events.iter().map(|&(e, sub)| p.observe(e, sub)).collect()
    }

    #[test]
    fn a_text_only_continuation_stops_once() {
        let out = run(&[
            (UserMessage { continuation: false }, false),
            (AssistantMessage { tool_requests: false }, false),
            (UserMessage { continuation: true }, false),
            (AssistantMessage { tool_requests: false }, false),
            (UserMessage { continuation: true }, false),
            (AssistantMessage { tool_requests: false }, false),
        ]);
        assert_eq!(out[3], Some(AutopilotStop::TextOnlyContinuation));
        assert!(out.iter().filter(|s| s.is_some()).count() == 1);
    }

    #[test]
    fn a_continuation_that_used_tools_keeps_going() {
        let mut p = AutopilotProgress::new();
        assert_eq!(p.observe(UserMessage { continuation: true }, false), None);
        assert_eq!(p.observe(ToolStart, false), None);
        assert_eq!(p.observe(AssistantMessage { tool_requests: false }, false), None);
        assert_eq!(p.observe(UserMessage { continuation: true }, false), None);
        assert_eq!(p.observe(AssistantMessage { tool_requests: true }, false), None);
        assert!(!p.stopped());
        assert_eq!(p.continuations(), 2);
    }

    #[test]
    fn a_repeat_nudge_with_no_work_stops() {
        let mut p = AutopilotProgress::new();
        p.observe(UserMessage { continuation: true }, false);
        assert_eq!(
            p.observe(UserMessage { continuation: true }, false),
            Some(AutopilotStop::RepeatContinuation)
        );
        assert_eq!(AutopilotStop::RepeatContinuation.as_str(), "repeat-continuation");
    }

    #[test]
    fn sub_agent_events_only_count_tool_starts() {
        let mut p = AutopilotProgress::new();
        p.observe(UserMessage { continuation: true }, false);
        // A sub-agent's text-only answer says nothing about the root agent.
        assert_eq!(p.observe(AssistantMessage { tool_requests: false }, true), None);
        assert_eq!(p.observe(UserMessage { continuation: true }, true), None);
        // Its tool start is progress.
        p.observe(ToolStart, true);
        assert_eq!(p.observe(AssistantMessage { tool_requests: false }, false), None);
        assert!(!p.stopped());
    }

    #[test]
    fn a_plain_user_message_ends_the_continuation() {
        let mut p = AutopilotProgress::new();
        p.observe(UserMessage { continuation: true }, false);
        p.observe(UserMessage { continuation: false }, false);
        assert_eq!(p.observe(AssistantMessage { tool_requests: false }, false), None);
        assert_eq!(p.observe(Other, false), None);
    }
}
