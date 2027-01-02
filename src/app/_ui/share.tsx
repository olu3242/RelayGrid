"use client";
const B = "rounded-lg border border-cloud/20 px-2 py-1 text-xs font-semibold text-cloud hover:bg-cloud/10";

function copy(b: HTMLButtonElement, text: string) {
  void navigator.clipboard.writeText(text).then(() => { b.textContent = "Copied"; }, () => window.prompt("Copy this", text));
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  return <button type="button" className={B} onClick={(e) => copy(e.currentTarget, text)}>{label}</button>;
}

/**
 * Share a one-time link from the person's own mail or messages app: Ziplogistics itself sends nothing. Takes a path, never a URL, so a
 * crafted page address cannot turn these buttons into a link to another site.
 */
export function ShareLink({ path }: { path: string }) {
  const invite = path.startsWith("/join/");
  const full = () => new URL(path, window.location.origin).toString();
  const text = () => (invite ? "You are invited to join on Ziplogistics. The link works once, for your email address: " : "Track your delivery: ") + full();
  const subject = invite ? "Your Ziplogistics invitation" : "Track your delivery";
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      <button type="button" className={B} onClick={(e) => copy(e.currentTarget, full())}>Copy link</button>
      <button type="button" className={B} onClick={() => { window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text())}`; }}>Email it</button>
      <button type="button" className={B} onClick={() => { window.location.href = `sms:?&body=${encodeURIComponent(text())}`; }}>Text it</button>
    </div>
  );
}
