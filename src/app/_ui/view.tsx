"use client";
import { createContext, useContext } from "react";
import type { View } from "@/lib/view";

const Ctx = createContext<View>("compact");
export const ViewProvider = Ctx.Provider;
export const useView = () => useContext(Ctx);
