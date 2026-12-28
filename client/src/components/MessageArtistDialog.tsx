/**
 * Compose box for a client's message to an artist. Sending creates the
 * conversation (or reuses the existing one) and opens that thread.
 *
 * Anything labelled "Message" on an artist must go through this rather than
 * link to /app/messages: the inbox only lists threads that already exist, so
 * for a client with none it is a dead end.
 */
import { useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { CheckCircle, Loader2, MessageSquare, Send } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/_core/hooks/useAuth";
import { isArtistAccount } from "@shared/accountRole";

export default function MessageArtistDialog({
  artistUserId,
  artistName,
  placeholder,
  stayOnPage = false,
  onClose,
}: {
  artistUserId: number;
  artistName: string;
  placeholder?: string;
  /** Close after sending instead of opening the thread, so someone working
   *  through a list of artists keeps their place. The toast links to the chat. */
  stayOnPage?: boolean;
  onClose: () => void;
}) {
  const [, navigate] = useLocation();
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const utils = trpc.useUtils();

  const startConversation = trpc.messages.startConversation.useMutation({
    onSuccess: ({ conversationId }) => {
      // Otherwise a cached inbox can open without the new thread in it.
      utils.messages.invalidate();
      const threadUrl = `/app/messages?conversationId=${conversationId}`;
      if (stayOnPage) {
        toast.success(`Message sent to ${artistName}`, {
          action: { label: "Open chat", onClick: () => navigate(threadUrl) },
        });
        onClose();
        return;
      }
      setSent(true);
      setTimeout(() => {
        onClose();
        navigate(threadUrl);
      }, 1400);
    },
    onError: (e) => toast.error(e.message || "Failed to send message"),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Message {artistName}</DialogTitle></DialogHeader>
        {sent ? (
          <div className="flex flex-col items-center py-8 gap-4">
            <div className="w-14 h-14 rounded-full bg-green-50 flex items-center justify-center">
              <CheckCircle size={28} className="text-green-500" />
            </div>
            <p className="font-bold text-[#111] text-lg">Message sent!</p>
            <p className="text-sm text-gray-500 text-center">Opening your thread with {artistName}…</p>
          </div>
        ) : (
          <div className="space-y-4">
            <Textarea
              aria-label={`Message to ${artistName}`}
              placeholder={placeholder ?? `Hi ${artistName}, I'd love to chat about an opportunity…`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={5000}
              className="min-h-[120px] resize-none text-sm"
              autoFocus
            />
            <div className="flex items-center justify-between gap-3">
              <Button variant="outline" onClick={onClose} size="sm">Cancel</Button>
              <Button
                onClick={() => startConversation.mutate({ artistUserId, initialMessage: text.trim() })}
                disabled={!text.trim() || startConversation.isPending}
                className="bg-[#111] hover:bg-gray-800 text-white gap-2"
                size="sm"
              >
                {startConversation.isPending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                Send Message
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The "Message" button for an artist. First contact opens the compose box; if
 * a thread already exists it goes straight there. Only render it for someone
 * allowed to message (the server enforces that either way).
 */
export function MessageArtistButton({
  artistUserId,
  artistName,
  stayOnPage,
  className,
  children,
}: {
  artistUserId: number;
  artistName: string;
  stayOnPage?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [, navigate] = useLocation();
  const [open, setOpen] = useState(false);
  const { user } = useAuth();
  const isArtist = isArtistAccount(user as any);
  const { data: conversations } = trpc.messages.myConversations.useQuery({ limit: 200 }, { enabled: !!user });
  const existing = isArtist ? undefined : conversations?.find((c) => c.artistUserId === artistUserId);

  function handleClick() {
    if (existing) navigate(`/app/messages?conversationId=${existing.id}`);
    // An artist can't start a thread with another artist: just their inbox.
    else if (isArtist) navigate("/app/messages");
    else setOpen(true);
  }

  return (
    // Cards using this are clickable themselves, and React bubbles events out
    // of the dialog's portal too, so stop them here.
    <span className="contents" onClick={(e) => e.stopPropagation()}>
      <button type="button" onClick={handleClick} className={className}>
        {existing ? <><MessageSquare size={14} /> Open chat</> : children}
      </button>
      {open && (
        <MessageArtistDialog
          artistUserId={artistUserId}
          artistName={artistName}
          stayOnPage={stayOnPage}
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}
