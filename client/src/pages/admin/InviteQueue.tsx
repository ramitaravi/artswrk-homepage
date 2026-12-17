/**
 * Admin › Invite queue — the curated onboarding for BDC Faculty (and any
 * other faculty roster). Replaces "add artist, then they get a setup email".
 *
 *   Needs review → Brody checks the profile we built from their BDC Faculty
 *                  page and fixes anything, then Approve.
 *   Approved     → visible to studios; copy the invite (subject, text, claim
 *                  link) and send it yourself, then Mark invited.
 *   Invited      → waiting for them to claim.
 *   On Artswrk   → claimed, or already had an account (badge added).
 *
 * Rate, availability and travel come from the opt-in form and are team-only:
 * shown here, never to studios or on the profile.
 */
import { useState } from "react";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { CERT_PROGRAMS } from "@shared/certified";

type Stage = "needs_review" | "approved" | "invited" | "on_artswrk";
const STAGES: { key: Stage; label: string }[] = [
  { key: "needs_review", label: "Needs review" },
  { key: "approved", label: "Approved" },
  { key: "invited", label: "Invited" },
  { key: "on_artswrk", label: "Already on Artswrk" },
];

export default function InviteQueue() {
  const [program, setProgram] = useState("bdc-faculty");
  const [stage, setStage] = useState<Stage>("needs_review");
  const [editing, setEditing] = useState<number | null>(null);
  const utils = trpc.useUtils();
  const { data: rows = [], isLoading } = trpc.certified.adminQueue.useQuery({ program: program as any });
  const refresh = () => utils.certified.adminQueue.invalidate();
  const approve = trpc.certified.adminApprove.useMutation({ onSuccess: () => { toast.success("Approved — visible to studios"); refresh(); }, onError: (e) => toast.error(e.message) });
  const markInvited = trpc.certified.adminMarkInvited.useMutation({ onSuccess: () => { toast.success("Marked invited"); refresh(); } });

  const shown = rows.filter((r) => r.stage === stage);
  const faculty = CERT_PROGRAMS.filter((p) => p.group === "faculty");

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-semibold text-[#111]">Invite queue</h1>
          <p className="text-sm text-gray-500 mt-1">Review each profile, approve it, then send the invite yourself.</p>
        </div>
        <select value={program} onChange={(e) => setProgram(e.target.value)} className="h-10 px-3 rounded-full border border-gray-200 text-sm bg-white">
          {faculty.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
        </select>
      </div>

      <div className="flex flex-wrap gap-2 mb-5">
        {STAGES.map((s) => {
          const n = rows.filter((r) => r.stage === s.key).length;
          return (
            <button key={s.key} type="button" onClick={() => setStage(s.key)}
              className={`h-10 px-4 rounded-full text-sm font-medium ${stage === s.key ? "bg-[#111] text-white" : "bg-white border border-gray-200 text-gray-700"}`}>
              {s.label} <span className="opacity-60 tabular-nums ml-1">{n}</span>
            </button>
          );
        })}
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16 text-gray-400"><Loader2 className="animate-spin" /></div>
      ) : !shown.length ? (
        <p className="py-16 text-center text-sm text-gray-500">Nobody here.</p>
      ) : (
        <div className="space-y-3">
          {shown.map((r) => (
            <div key={r.id} className="rounded-2xl border border-gray-200 bg-white p-4">
              <div className="flex flex-wrap gap-4 items-start">
                {r.photo
                  ? <img src={r.photo} alt="" className="w-16 h-20 rounded-xl object-cover object-top flex-shrink-0" />
                  : <div className="w-16 h-20 rounded-xl bg-gray-100 flex-shrink-0" />}
                <div className="flex-1 min-w-[240px]">
                  <p className="font-semibold text-[#111]">{r.firstName} {r.lastName}</p>
                  <p className="text-xs text-gray-500">{r.email}{r.userId ? ` · Artswrk user ${r.userId}` : ""}</p>
                  {r.styles && <p className="text-xs text-gray-700 mt-1">{r.styles}</p>}
                  {r.bio ? <p className="text-xs text-gray-500 mt-1 line-clamp-2">{r.bio}</p> : <p className="text-xs text-amber-700 mt-1">No bio yet</p>}
                  <PrivateNotes notes={r.privateNotes as any} />
                </div>
                <div className="flex flex-wrap gap-2">
                  {r.sourceUrl && <a href={r.sourceUrl} target="_blank" rel="noreferrer" className="h-9 px-3 rounded-full border border-gray-200 text-xs font-semibold flex items-center gap-1"><ExternalLink size={12} />BDC page</a>}
                  <button type="button" onClick={() => setEditing(editing === r.id ? null : r.id)} className="h-9 px-3 rounded-full border border-gray-200 text-xs font-semibold">Edit</button>
                  {r.stage === "needs_review" && (
                    <button type="button" disabled={approve.isPending} onClick={() => approve.mutate({ id: r.id })}
                      className="h-9 px-4 rounded-full bg-[#111] text-white text-xs font-semibold flex items-center gap-1"><Check size={13} />Approve</button>
                  )}
                  {r.stage !== "needs_review" && <CopyInvite id={r.id} onCopied={() => !r.invitedAt && markInvited.mutate({ ids: [r.id] })} />}
                </div>
              </div>
              {editing === r.id && <EditProfile row={r} onDone={() => { setEditing(null); refresh(); }} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PrivateNotes({ notes }: { notes?: Record<string, string> | null }) {
  if (!notes) return null;
  const items = [["Rate", notes.rate], ["Travel", notes.travel], ["Wants", notes.jobInterests]].filter(([, v]) => v);
  if (!items.length) return null;
  return (
    <div className="mt-2 rounded-xl bg-gray-50 px-3 py-2 text-[11px] text-gray-600 space-y-0.5">
      <p className="font-semibold text-gray-500 uppercase tracking-wide text-[10px]">Team only</p>
      {items.map(([k, v]) => <p key={k}><span className="font-medium text-gray-700">{k}:</span> {v}</p>)}
    </div>
  );
}

function CopyInvite({ id, onCopied }: { id: number; onCopied: () => void }) {
  const [load, setLoad] = useState(false);
  const { data, isFetching } = trpc.certified.adminInviteText.useQuery({ id }, { enabled: load });
  async function copy() {
    if (!data) { setLoad(true); return; }
    await navigator.clipboard.writeText(`To: ${data.to}\nSubject: ${data.subject}\n\n${data.body}`);
    toast.success("Invite copied — paste it into Gmail");
    onCopied();
  }
  return (
    <button type="button" onClick={copy} disabled={isFetching}
      className="h-9 px-4 rounded-full bg-[#111] text-white text-xs font-semibold flex items-center gap-1">
      {isFetching ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />}{data ? "Copy invite" : "Get invite"}
    </button>
  );
}

function EditProfile({ row, onDone }: { row: any; onDone: () => void }) {
  const [f, setF] = useState({ firstName: row.firstName ?? "", lastName: row.lastName ?? "", city: row.city ?? "", state: row.state ?? "", styles: row.styles ?? "", photoUrl: row.photo ?? "", bio: row.bio ?? "" });
  const save = trpc.certified.adminUpdateProfile.useMutation({ onSuccess: () => { toast.success("Saved"); onDone(); }, onError: (e) => toast.error(e.message) });
  const input = (k: keyof typeof f, label: string) => (
    <label className="text-xs text-gray-500">{label}
      <input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} className="mt-1 w-full h-10 px-3 rounded-xl border border-gray-200 text-sm text-[#111]" />
    </label>
  );
  return (
    <div className="mt-4 pt-4 border-t border-gray-100 grid grid-cols-2 gap-3">
      {input("firstName", "First name")}{input("lastName", "Last name")}
      {input("city", "City")}{input("state", "State")}
      <div className="col-span-2">{input("styles", "Styles")}</div>
      <div className="col-span-2">{input("photoUrl", "Photo URL")}</div>
      <label className="col-span-2 text-xs text-gray-500">Bio
        <textarea value={f.bio} onChange={(e) => setF({ ...f, bio: e.target.value })} rows={6} className="mt-1 w-full p-3 rounded-xl border border-gray-200 text-sm text-[#111]" />
      </label>
      <div className="col-span-2 flex gap-2">
        <button type="button" disabled={save.isPending} onClick={() => save.mutate({ id: row.id, ...f })} className="h-10 px-5 rounded-full bg-[#111] text-white text-sm font-semibold">Save</button>
        <button type="button" onClick={onDone} className="h-10 px-5 rounded-full border border-gray-200 text-sm font-semibold">Cancel</button>
      </div>
    </div>
  );
}
