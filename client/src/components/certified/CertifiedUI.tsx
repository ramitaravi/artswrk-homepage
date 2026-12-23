/**
 * Shared pieces for certified teachers and verified faculty on the studio
 * side: credential badges, the "Message → Premium or $40" choice, and
 * Invite to a Job.
 *
 * Pricing (Dec 2026, per Mandy): browsing is free for every studio. Messaging
 * needs Premium ($65/mo, message anyone) or a $40 one-time unlock for one
 * artist. Inviting an artist to a job is always free.
 */
import { useState } from "react";
import { Link } from "wouter";
import { Check, Crown, Loader2, Lock, MessageSquare, Send, Briefcase } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { useUpgrade, audienceForPlanTier, UPGRADE_MONTHLY_LIST_PRICE } from "@/lib/useUpgrade";
import { openPendingTab } from "@/lib/openCheckoutTab";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { ARTIST_UNLOCK_PRICE_LABEL, certBadge, certProgramLabel } from "@shared/certified";

export type Cred = { program: string; course?: string | null; current?: boolean; status?: string | null };

/** Round badge artwork (or a small text chip), lapsed ones greyed. */
export function CertBadges({ items, size = 28, max = 6, className = "" }: { items: Cred[]; size?: number; max?: number; className?: string }) {
  const seen = new Set<string>();
  const out: React.ReactNode[] = [];
  for (const l of items) {
    const b = certBadge(l.program, l.course);
    const key = "img" in b ? b.img : b.chip;
    if (seen.has(key)) continue;
    seen.add(key);
    const dim = l.current === false ? "opacity-40 grayscale" : "";
    out.push("img" in b
      ? <img key={key} src={b.img} alt={b.alt} title={b.alt} style={{ height: size, width: size }}
          className={`rounded-full bg-white shadow-sm ${dim}`} />
      : <span key={key} title={b.chip} style={{ height: size, minWidth: size }}
          className={`rounded-full border border-gray-200 bg-white px-2 text-[10px] font-semibold flex items-center justify-center text-gray-700 ${dim}`}>
          {b.chip}
        </span>);
  }
  if (!out.length) return null;
  return <div className={`flex flex-wrap items-center gap-1 ${className}`}>{out.slice(0, max)}</div>;
}

/** One line naming the top credential, e.g. "BDC Faculty" or "Acrobatic Arts · Module 2". */
export function credLine(items: Cred[]): string | null {
  const top = items.find((i) => i.current !== false) ?? items[0];
  if (!top) return null;
  return certProgramLabel(top.program);
}

type Target = { certifiedTeacherId?: number; artistUserId?: number };

/**
 * Message button. Premium or unlocked → `onMessage`. Otherwise it opens the
 * choice: subscribe, or unlock just this artist for $40.
 */
export function MessageButton({
  target, name, onMessage, className = "",
}: { target: Target; name: string; onMessage: () => void; className?: string }) {
  const { data: access, isLoading } = trpc.certified.access.useQuery(target as any);
  const [open, setOpen] = useState(false);
  const canMessage = access?.canMessage ?? false;
  return (
    <>
      <button
        type="button"
        disabled={isLoading}
        onClick={() => (canMessage ? onMessage() : setOpen(true))}
        className={`w-full h-12 rounded-full text-[15px] font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60 ${
          canMessage ? "bg-[#111] text-white hover:bg-[#2a2a2a]" : "bg-white text-[#111] border border-gray-300 hover:border-[#111]"
        } ${className}`}
      >
        {canMessage ? <MessageSquare size={16} /> : <Lock size={15} />} Message
      </button>
      <MessageUnlockDialog open={open} onOpenChange={setOpen} target={target} name={name} />
    </>
  );
}

export function MessageUnlockDialog({
  open, onOpenChange, target, name,
}: { open: boolean; onOpenChange: (o: boolean) => void; target: Target; name: string }) {
  const { user } = useAuth();
  const audience = audienceForPlanTier((user as any)?.planTier);
  const { start: startUpgrade, pending: upgradePending } = useUpgrade();
  const checkout = trpc.certified.checkoutUnlock.useMutation();
  const [busy, setBusy] = useState(false);

  async function unlock() {
    setBusy(true);
    const tab = openPendingTab();
    try {
      const r = await checkout.mutateAsync({
        ...target,
        origin: window.location.origin,
        returnPath: window.location.pathname + window.location.search,
      });
      if (r.already) { tab.cancel(); toast.success("You can already message this artist."); onOpenChange(false); return; }
      tab.go(r.url);
    } catch (e: any) {
      tab.cancel();
      toast.error(e.message || "Couldn't open checkout.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md p-6">
        <DialogHeader>
          <DialogTitle className="text-xl font-semibold text-[#111]">Message {name}</DialogTitle>
          <DialogDescription className="text-sm text-gray-500">Pick one. Inviting to a job is always free.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 pt-2">
          <button type="button" disabled={upgradePending}
            onClick={() => startUpgrade({ audience })}
            className="w-full text-left rounded-2xl border-2 border-[#111] p-4 hover:bg-gray-50 transition-colors disabled:opacity-60">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-2 text-[15px] font-semibold text-[#111]"><Crown size={16} /> Premium</span>
              <span className="text-[15px] font-semibold text-[#111]">{UPGRADE_MONTHLY_LIST_PRICE[audience]}</span>
            </div>
            <p className="mt-1 text-sm text-gray-500">Message every artist. Cancel anytime.</p>
          </button>
          <button type="button" disabled={busy} onClick={unlock}
            className="w-full text-left rounded-2xl border border-gray-200 p-4 hover:border-gray-400 transition-colors disabled:opacity-60">
            <div className="flex items-center justify-between">
              <span className="text-[15px] font-semibold text-[#111]">Just {name}</span>
              <span className="text-[15px] font-semibold text-[#111]">{busy ? <Loader2 size={16} className="animate-spin" /> : `${ARTIST_UNLOCK_PRICE_LABEL} once`}</span>
            </div>
            <p className="mt-1 text-sm text-gray-500">Message this one artist. No subscription.</p>
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Compose and send a first message to a certified teacher (claimed or not). */
export function MessageComposer({
  open, onOpenChange, certifiedTeacherId, name,
}: { open: boolean; onOpenChange: (o: boolean) => void; certifiedTeacherId: number; name: string; claimed?: boolean }) {
  const [text, setText] = useState("");
  const send = trpc.certified.sendMessage.useMutation({
    onSuccess: (r) => {
      toast.success(`Message sent to ${name.split(" ")[0]}.`);
      setText("");
      onOpenChange(false);
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg p-6">
        <DialogHeader>
          <DialogTitle className="text-xl font-semibold text-[#111]">Message {name}</DialogTitle>
          <DialogDescription className="text-sm text-gray-500">Replies land in your Messages.</DialogDescription>
        </DialogHeader>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} maxLength={5000}
          placeholder="Hi! We're looking for an acro teacher for Saturdays…"
          className="w-full rounded-2xl border border-gray-200 p-3 text-sm focus:outline-none focus:border-[#111]" />
        <button type="button" disabled={!text.trim() || send.isPending}
          onClick={() => send.mutate({ certifiedTeacherId, message: text })}
          className="w-full h-12 rounded-full bg-[#111] text-white text-[15px] font-semibold flex items-center justify-center gap-2 disabled:opacity-50">
          {send.isPending ? <Loader2 size={16} className="animate-spin" /> : <Send size={15} />} Send
        </button>
      </DialogContent>
    </Dialog>
  );
}

/** Invite to a Job: free on every plan. */
export function InviteToJobButton({ target, name, className = "" }: { target: Target; name: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const [sentFor, setSentFor] = useState<Set<number>>(new Set());
  const { data: jobs, isLoading } = trpc.certified.myOpenJobs.useQuery(undefined, { enabled: open });
  const invite = trpc.certified.inviteToJob.useMutation({
    onSuccess: (r, v) => {
      setSentFor((s) => new Set(s).add(v.jobId));
      toast.success(r.alreadyInvited ? "Already invited to that job." : `Invited ${name.split(" ")[0]}.`);
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className={`w-full h-12 rounded-full bg-[#111] text-white text-[15px] font-semibold flex items-center justify-center gap-2 hover:bg-[#2a2a2a] transition-colors ${className}`}>
        <Briefcase size={16} /> Invite to a Job
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md p-6">
          <DialogHeader>
            <DialogTitle className="text-xl font-semibold text-[#111]">Invite {name} to a job</DialogTitle>
            <DialogDescription className="text-sm text-gray-500">Free. They get an email with the job.</DialogDescription>
          </DialogHeader>
          {isLoading ? (
            <div className="flex justify-center py-8 text-gray-400"><Loader2 className="animate-spin" /></div>
          ) : !jobs?.length ? (
            <div className="text-center py-4">
              <p className="text-sm text-gray-500 mb-4">You don’t have an open job yet.</p>
              <Link href="/post-job" className="inline-flex h-11 items-center px-6 rounded-full text-white text-sm font-semibold bg-gradient-to-r from-[#FFBC5D] to-[#F25722]">+ Post a Job</Link>
            </div>
          ) : (
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {jobs.map((j) => {
                const sent = sentFor.has(j.id);
                return (
                  <div key={j.id} className="flex items-center gap-3 rounded-2xl border border-gray-200 p-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-[#111] truncate">{j.title || `Job #${j.id}`}</p>
                      {j.startDate && <p className="text-xs text-gray-500">{new Date(j.startDate as any).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</p>}
                    </div>
                    <button type="button" disabled={sent || invite.isPending}
                      onClick={() => invite.mutate({ ...target, jobId: j.id, origin: window.location.origin })}
                      className={`h-9 px-4 rounded-full text-sm font-semibold ${sent ? "bg-green-50 text-green-700" : "bg-[#111] text-white"} disabled:opacity-80`}>
                      {sent ? <span className="flex items-center gap-1"><Check size={14} />Invited</span> : "Invite"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
