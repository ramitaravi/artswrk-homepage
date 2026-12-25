/** Cloudflare Turnstile CAPTCHA. The answer is only trusted once the server has checked it. */
import { useEffect, useRef, useState } from "react";

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
};
const api = () => (window as unknown as { turnstile?: TurnstileApi }).turnstile;

let loading: Promise<void> | null = null;
function loadScript(): Promise<void> {
  if (api()) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => { loading = null; script.remove(); reject(new Error("CAPTCHA failed to load")); };
    document.head.appendChild(script);
  });
  return loading;
}

/** An answer works once — change `key` to get a fresh one after a failed submit. */
export default function Turnstile({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const report = useRef(onToken);
  report.current = onToken;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let id: string | undefined;
    let gone = false;
    loadScript().then(() => {
      if (gone || !box.current) return;
      id = api()?.render(box.current, {
        sitekey: siteKey,
        theme: "light",
        size: "flexible",
        callback: (token: string) => { setFailed(false); report.current(token); },
        "expired-callback": () => report.current(""),
        "error-callback": () => { report.current(""); setFailed(true); return true; },
      });
    }).catch(() => { if (!gone) setFailed(true); });
    return () => { gone = true; if (id) api()?.remove(id); };
  }, [siteKey]);

  return (
    <div>
      <div ref={box} className="min-h-[65px]" />
      {failed && (
        <p role="alert" className="text-sm text-red-600">
          The security check didn't load. Turn off any ad blocker for this page, then refresh.
        </p>
      )}
    </div>
  );
}
