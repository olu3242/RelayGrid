import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Ziplogistics Courier", short_name: "Ziplogistics", start_url: "/app/courier", scope: "/", display: "standalone",
    background_color: "#FFFFFF", theme_color: "#FFFFFF",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
