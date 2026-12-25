/**
 * Photo size limits, shared by the browser and the server. Vercel refuses request bodies over 4.5 MB before our code runs, and
 * offline photos travel as base64 (a third larger), so one stored photo is capped at 3 MB. Phones produce larger ones: the
 * courier's device shrinks those before hashing and sending (src/app/app/courier/prepare-photo.ts).
 */
export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
export const PHOTO_TOO_LARGE = "Photo must be under 3 MB.";
/** One sync request: a full-size photo as base64 (4.19 MB) plus its envelope fits; two do not. */
export const MAX_SYNC_BYTES = 4_400_000;
