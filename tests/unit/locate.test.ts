import { describe, expect, it } from "vitest";
import { CensusGeocoder, directionsLink, geocoderFromEnv, type Geocoder } from "@/server/adapters/routing";
import { locateAddress } from "@/server/services/locate";
import { redirectLocal } from "@/server/redirect";
import { inviteLink } from "@/server/invite";
import { chicagoLocalToIso, toChicagoLocal } from "@/lib/time";

const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
const at = (postalCode: string | null): Geocoder => ({ id: "t", geocode: async () => ({ lat: 29.4, lng: -98.4, postalCode, quality: "APPROXIMATE", source: "t", displayName: null }) });

describe("address lookup", () => {
  it("is off unless chosen, and refuses an unknown or incomplete choice", () => {
    expect(geocoderFromEnv({})).toBeNull();
    expect(geocoderFromEnv({ GEOCODER: "" })).toBeNull();
    expect(geocoderFromEnv({ GEOCODER: "census" })?.id).toBe("us-census");
    expect(geocoderFromEnv({ GEOCODER: "nominatim", GEOCODER_URL: "http://n/" })?.id).toBe("nominatim:http://n");
    expect(() => geocoderFromEnv({ GEOCODER: "nominatim" })).toThrow(/GEOCODER_URL/);
    expect(() => geocoderFromEnv({ GEOCODER: "google" })).toThrow(/must be/);
  });
  it("Census: x is longitude, y is latitude; misses and failures are null", async () => {
    const match = { coordinates: { x: -98.4861, y: 29.426 }, matchedAddress: "300 ALAMO PLZ", addressComponents: { zip: "78205" } };
    expect(await new CensusGeocoder({ fetchImpl: reply({ result: { addressMatches: [match] } }) }).geocode("a")).toMatchObject({ lat: 29.426, lng: -98.4861, postalCode: "78205", quality: "APPROXIMATE" });
    expect(await new CensusGeocoder({ fetchImpl: reply({ result: { addressMatches: [] } }) }).geocode("a")).toBeNull();
    expect(await new CensusGeocoder({ fetchImpl: reply({}, 503) }).geocode("a")).toBeNull();
  });
  it("accepts a result only inside the ZIP the person typed", async () => {
    expect(await locateAddress("1 A St", "78205", at("78205"))).toEqual({ lat: 29.4, lng: -98.4 });
    expect(await locateAddress("1 A St", "78205", at("78209"))).toBeNull();
    expect(await locateAddress("1 A St", "78205", at(null))).toBeNull();
  });
});

it("redirects after sign-in steps stay on the address the person used, and never leave the site", () => {
  expect(redirectLocal("/app?ok=1").headers.get("location")).toBe("/app?ok=1");
  for (const bad of ["https://evil.test", "//evil.test", "/\\evil.test", "app"]) expect(() => redirectLocal(bad)).toThrow(/local path/);
});
it("invitation links have one slash and no host when none is configured", () => {
  const old = process.env.AUTH_SITE_URL;
  try {
    process.env.AUTH_SITE_URL = "https://a.test/"; expect(inviteLink("x")).toBe("https://a.test/join/x");
    delete process.env.AUTH_SITE_URL; expect(inviteLink("x")).toBe("/join/x");
  } finally { if (old === undefined) delete process.env.AUTH_SITE_URL; else process.env.AUTH_SITE_URL = old; }
});

describe("B88/B94 helpers", () => {
  it("offers directions only when the operator chose a maps app", () => {
    expect(directionsLink("1 Main St", "78205", {})).toBeNull();
    expect(directionsLink("1 Main St & Elm", "78205", { DIRECTIONS: "google" })).toBe("https://www.google.com/maps/dir/?api=1&destination=1%20Main%20St%20%26%20Elm%2C%2078205");
    expect(() => directionsLink("x", null, { DIRECTIONS: "bing" })).toThrow("DIRECTIONS must be");
  });
  it("shows and reads San Antonio time whatever zone the server runs in, across daylight saving", () => {
    for (const local of ["2027-01-15T09:30", "2027-07-15T09:30"]) expect(toChicagoLocal(chicagoLocalToIso(local))).toBe(local);
    expect(toChicagoLocal(null)).toBe("");
  });
});
