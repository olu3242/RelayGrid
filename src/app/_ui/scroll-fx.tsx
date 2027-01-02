"use client";
import { useEffect } from "react";

/** Scroll motion for [data-reveal] (comes in once) and [data-travel] (--p runs from 0 to 1 while it crosses the screen). Without scripts, or when a person asks for less motion, everything is simply there. */
export function ScrollFx() {
  useEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const show = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { e.target.classList.remove("zwait"); show.unobserve(e.target); } }, { rootMargin: "0px 0px -8%" });
    for (const el of document.querySelectorAll("[data-reveal]")) if (el.getBoundingClientRect().top > innerHeight) { el.classList.add("zwait"); show.observe(el); }   // what is on screen already never blinks
    const travel = [...document.querySelectorAll<HTMLElement>("[data-travel]")];
    let frame = 0;
    const draw = () => { frame = 0; for (const el of travel) { const r = el.getBoundingClientRect(); el.style.setProperty("--p", Math.min(1, Math.max(0, (innerHeight * 0.8 - r.top) / (r.height + innerHeight * 0.3))).toFixed(3)); } };
    const ask = () => { frame ||= requestAnimationFrame(draw); };
    draw(); addEventListener("scroll", ask, { passive: true }); addEventListener("resize", ask);
    return () => { show.disconnect(); cancelAnimationFrame(frame); removeEventListener("scroll", ask); removeEventListener("resize", ask); for (const el of document.querySelectorAll(".zwait")) el.classList.remove("zwait"); };
  }, []);
  return null;
}
