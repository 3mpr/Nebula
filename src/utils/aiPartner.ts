// Keep the partner destination and OpenAI-compatible API separate: opening the
// website never includes a user's API key or chat messages.
export const AI_PARTNER = {
    name: "crax-gpt",
    website: "https://gpt.crax.lol",
    apiBase: "https://gpt.crax.lol/v1"
} as const;

export function partnerBrowserUrl(lang: string): string {
    const locale = lang === "jp" ? "jp" : "en_US";
    return `/${locale}/browser/?url=${encodeURIComponent(AI_PARTNER.website)}`;
}
