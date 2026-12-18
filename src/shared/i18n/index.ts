import { en } from "./en";
import { vi } from "./vi";

export type Lang = "vi" | "en";

const tables = { vi, en };

// Active language (switchable between "en" and "vi").
export const lang: Lang = "en";
export const S = tables[lang];
