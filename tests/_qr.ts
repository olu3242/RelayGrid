/** A code from src/lib/qr.ts as picture points: RGBA, black on white, with the quiet zone around it. */
export function raster({ size, path }: { size: number; path: string }, scale: number, width = (size + 8) * scale, height = width) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255), left = Math.floor((width - size * scale) / 2), top = Math.floor((height - size * scale) / 2);
  for (const [, x, y] of path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) for (let j = 0; j < scale; j++) for (let i = 0; i < scale; i++)
    data.fill(0, ((top + Number(y) * scale + j) * width + left + Number(x) * scale + i) * 4, ((top + Number(y) * scale + j) * width + left + Number(x) * scale + i) * 4 + 3);
  return { data, width, height };
}
