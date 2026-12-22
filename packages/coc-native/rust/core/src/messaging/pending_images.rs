//! Images sent without instructions, kept until their sender says what to do
//! with them. The images themselves stay with the caller, keyed by batch
//! number; this decides which batch a message adds to, and when one ends.

use std::collections::HashMap;

/// Images one request may carry.
pub const MAX_IMAGES: usize = 5;
/// How long a batch waits, from its first image.
pub const TTL_MS: f64 = 30.0 * 60_000.0;
/// Batches waiting at once. One more is refused rather than pushing out
/// somebody else's images.
pub const MAX_CONTEXTS: usize = 256;
/// Delivered message ids remembered, so a redelivery adds nothing.
const MAX_SEEN: usize = 2_000;

/// Whose images they are and in which conversation.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Context {
    pub platform: String,
    pub conversation_id: String,
    pub thread_id: Option<String>,
    pub sender_id: String,
}

/// The repo and chat the images were meant for.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub workspace_id: String,
    pub chat_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Expired,
    BindingChanged,
    BatchLimit,
    Capacity,
    Identity,
    Cancelled,
}

impl Refusal {
    pub const ALL: [Refusal; 6] = [
        Refusal::Expired,
        Refusal::BindingChanged,
        Refusal::BatchLimit,
        Refusal::Capacity,
        Refusal::Identity,
        Refusal::Cancelled,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Refusal::Expired => "expired",
            Refusal::BindingChanged => "binding-changed",
            Refusal::BatchLimit => "batch-limit",
            Refusal::Capacity => "capacity",
            Refusal::Identity => "identity",
            Refusal::Cancelled => "cancelled",
        }
    }

    /// What the sender is told.
    pub fn message(self) -> String {
        match self {
            Refusal::Expired => {
                "The pending images expired. Send them again with instructions.".into()
            }
            Refusal::BindingChanged => {
                "The repository or topic changed. Send the images again in this chat.".into()
            }
            Refusal::BatchLimit => {
                format!("Send at most {MAX_IMAGES} images before giving instructions.")
            }
            Refusal::Capacity => {
                "Too many image requests are waiting. Send the images again with instructions."
                    .into()
            }
            Refusal::Identity => {
                "Could not identify the image sender or chat. Send the images again in a supported chat."
                    .into()
            }
            Refusal::Cancelled => {
                "The messaging connection stopped. Reconnect and send the images again.".into()
            }
        }
    }
}

struct Batch {
    number: u32,
    target: Target,
    images: usize,
    expires_at: f64,
}

/// What adding a message's images did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Added {
    /// The message was already counted.
    Duplicate,
    /// Its images join this batch.
    Batch(u32),
}

/// One connection's waiting batches. Every operation also reports the batches
/// it ended through [`PendingImages::take_ended`].
#[derive(Default)]
pub struct PendingImages {
    batches: HashMap<Context, Batch>,
    /// Counted messages with the time they are forgotten, oldest first.
    seen: Vec<(Context, String, f64)>,
    last_number: u32,
    ended: Vec<u32>,
    disposed: bool,
}

impl PendingImages {
    /// Batches ended since the last call; their images can be dropped.
    pub fn take_ended(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.ended)
    }

    pub fn add(
        &mut self,
        context: &Context,
        target: &Target,
        message_id: &str,
        images: usize,
        now: f64,
    ) -> Result<Added, Refusal> {
        if self.disposed {
            return Err(Refusal::Cancelled);
        }
        check_scope(context, target)?;
        if message_id.is_empty() {
            return Err(Refusal::Identity);
        }
        self.seen.retain(|(_, _, forgotten_at)| *forgotten_at > now);
        if self.seen.iter().any(|(of, id, _)| id == message_id && of == context) {
            return Ok(Added::Duplicate);
        }
        if images == 0 || images > MAX_IMAGES {
            return Err(Refusal::BatchLimit);
        }
        if self.batches.get(context).is_some_and(|batch| batch.target != *target) {
            self.end(context);
        }
        if self.batches.get(context).is_some_and(|batch| batch.expires_at <= now) {
            self.end(context);
            return Err(Refusal::Expired);
        }
        let number = match self.batches.get_mut(context) {
            Some(batch) => {
                if batch.images + images > MAX_IMAGES {
                    return Err(Refusal::BatchLimit);
                }
                batch.images += images;
                batch.number
            }
            None => {
                if self.batches.len() >= MAX_CONTEXTS {
                    return Err(Refusal::Capacity);
                }
                self.last_number = self.last_number.wrapping_add(1);
                let batch = Batch {
                    number: self.last_number,
                    target: target.clone(),
                    images,
                    expires_at: now + TTL_MS,
                };
                self.batches.insert(context.clone(), batch);
                self.last_number
            }
        };
        self.seen.push((context.clone(), message_id.into(), now + TTL_MS));
        if self.seen.len() > MAX_SEEN {
            self.seen.remove(0);
        }
        Ok(Added::Batch(number))
    }

    /// Whether the sender has a batch, expired or not.
    pub fn has(&self, context: &Context) -> Result<bool, Refusal> {
        check_context(context)?;
        Ok(self.batches.contains_key(context))
    }

    /// Images waiting for exactly this repo and chat.
    pub fn count(&self, context: &Context, target: &Target, now: f64) -> Result<usize, Refusal> {
        check_scope(context, target)?;
        Ok(self
            .batches
            .get(context)
            .filter(|batch| batch.target == *target && batch.expires_at > now)
            .map_or(0, |batch| batch.images))
    }

    /// Hands the batch over, once. A batch meant for another chat, or an
    /// expired one, ends without being handed over.
    pub fn take(
        &mut self,
        context: &Context,
        target: &Target,
        now: f64,
    ) -> Result<Option<u32>, Refusal> {
        check_scope(context, target)?;
        let Some(batch) = self.batches.remove(context) else { return Ok(None) };
        let refusal = if batch.target != *target {
            Refusal::BindingChanged
        } else if batch.expires_at <= now {
            Refusal::Expired
        } else {
            return Ok(Some(batch.number));
        };
        self.ended.push(batch.number);
        Err(refusal)
    }

    /// Ends the sender's batch.
    pub fn discard(&mut self, context: &Context) -> Result<(), Refusal> {
        check_context(context)?;
        self.end(context);
        Ok(())
    }

    /// Ends every sender's batch in one conversation thread.
    pub fn discard_conversation(
        &mut self,
        platform: &str,
        conversation_id: &str,
        thread_id: Option<&str>,
    ) -> Result<(), Refusal> {
        if conversation_id.is_empty() {
            return Err(Refusal::Identity);
        }
        let ended = &mut self.ended;
        self.batches.retain(|context, batch| {
            let of_conversation = context.platform == platform
                && context.conversation_id == conversation_id
                && context.thread_id.as_deref() == thread_id;
            if of_conversation {
                ended.push(batch.number);
            }
            !of_conversation
        });
        Ok(())
    }

    /// The connection stopped: every batch ends and no more are taken.
    pub fn dispose(&mut self) {
        self.disposed = true;
        self.ended.extend(self.batches.drain().map(|(_, batch)| batch.number));
        self.seen.clear();
    }

    fn end(&mut self, context: &Context) {
        self.ended.extend(self.batches.remove(context).map(|batch| batch.number));
    }
}

fn check_context(context: &Context) -> Result<(), Refusal> {
    let complete = !context.conversation_id.is_empty()
        && !context.sender_id.is_empty()
        && context.thread_id.as_deref() != Some("");
    if complete {
        Ok(())
    } else {
        Err(Refusal::Identity)
    }
}

fn check_scope(context: &Context, target: &Target) -> Result<(), Refusal> {
    if target.workspace_id.is_empty() || target.chat_id.as_deref() == Some("") {
        return Err(Refusal::Identity);
    }
    check_context(context)
}
