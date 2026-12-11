import { closeInstallPrompt, useInstallPromptOpen } from "../install-prompt";
import { LogoMark } from "./Logo";
import { useWiiSound } from "./useWiiSound";

/** Safari's Share glyph, so the instruction matches what's on screen. */
function ShareGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="mx-0.5 inline h-4 w-4 -translate-y-px text-wii-deep" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-label="Share">
      <path d="M12 3v12M8 7l4-4 4 4" />
      <path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" />
    </svg>
  );
}

/** iOS/iPadOS Safari advice: install to keep downloads. Never blocks anything — downloads run underneath. */
export function InstallPrompt() {
  const open = useInstallPromptOpen();
  const s = useWiiSound();
  if (!open) return null;
  return (
    <>
      <div className="fixed inset-0 z-[90] bg-black/50 backdrop-blur-sm" onClick={() => closeInstallPrompt(false)} />
      <div className="pointer-events-none fixed inset-0 z-[91] flex items-end justify-center p-4 pb-[calc(var(--hokago-safe-bottom)+1rem)] sm:items-center">
        <div role="dialog" aria-label="Keep your downloads" className="panel pointer-events-auto w-full max-w-[420px] rounded-[30px] p-7">
          <div className="mb-4 flex items-center gap-3">
            <LogoMark className="h-9 w-9 shrink-0" />
            <h2 className="font-display text-section font-black tracking-[-0.01em]">Keep your downloads</h2>
          </div>
          <p className="text-meta leading-relaxed text-ink-2">
            Add hokago to your Home Screen and your downloads stay put: tap <ShareGlyph /> then{" "}
            <span className="font-bold text-ink">Add to Home Screen</span>, and open hokago from there.
          </p>
          <p className="mt-3 text-meta leading-relaxed text-ink-2">
            Or skip it — Safari clears downloads after 7 days of not opening hokago. The clock resets every time you open it.
          </p>
          <div className="mt-6 flex justify-end">
            <button
              className="btn btn-ghost"
              onClick={() => {
                s.select();
                closeInstallPrompt(true);
              }}
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
