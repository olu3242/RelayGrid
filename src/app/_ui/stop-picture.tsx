import type { LabelStage } from "@/domains/labels/label";
import { STAGE_WORD } from "@/domains/labels/label";

const PARCEL = <><rect x="35" y="37" width="20" height="17" rx="2" fill="#E0A458" stroke="#14170F" strokeWidth="2" /><path d="M45 37v6" stroke="#14170F" strokeWidth="2" /></>;
/** A shop with a parcel going out, a home with one coming in. Square and round as the pins on the map, so they also differ in black and white. */
const ART: Record<LabelStage, React.ReactNode> = {
  pickup: <><rect x="1.5" y="1.5" width="61" height="61" rx="10" fill="#FFF0D9" stroke="#14170F" strokeWidth="2.5" />
    <path d="M12 25h34v27H12z" fill="#fff" stroke="#14170F" strokeWidth="2" /><path d="M10 14h38l3 11H7z" fill="#fff" stroke="#14170F" strokeWidth="2" /><path d="M17 14h7v11h-9zM34 14h7l3 11h-9z" fill="#A84300" />
    <path d="M17 31h11v21H17z" fill="#FFD9A8" stroke="#14170F" strokeWidth="2" />{PARCEL}<path d="M45 34V22m-5 5 5-5 5 5" fill="none" stroke="#A84300" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" /></>,
  dropoff: <><circle cx="32" cy="32" r="30.5" fill="#E6F7C9" stroke="#14170F" strokeWidth="2.5" />
    <path d="M14 29h28v23H14z" fill="#fff" stroke="#14170F" strokeWidth="2" /><path d="M9 31 28 14l19 17z" fill="#3B6B00" stroke="#14170F" strokeWidth="2" strokeLinejoin="round" />
    <path d="M19 36h10v16H19z" fill="#B8F53C" stroke="#14170F" strokeWidth="2" />{PARCEL}<path d="M50 17v15m-5-5 5 5 5-5" fill="none" stroke="#3B6B00" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" /></>,
};

/** Decorative: always used next to the word, never instead of it. */
export const StopPicture = ({ kind, className = "size-9" }: { kind: LabelStage; className?: string }) =>
  <svg viewBox="0 0 64 64" aria-hidden="true" data-stop-picture={kind} className={`flex-none ${className}`}>{ART[kind]}</svg>;

export const StopTag = ({ kind, className = "size-9", children }: { kind: LabelStage; className?: string; children?: React.ReactNode }) =>
  <span className="inline-flex items-center gap-2 font-semibold"><StopPicture kind={kind} className={className} /><span className="whitespace-nowrap">{STAGE_WORD[kind]}{children}</span></span>;
