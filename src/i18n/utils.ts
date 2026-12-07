import { defaultLang, ui } from "./ui";

// Each getStaticPaths() must return fresh arrays/entries: Astro attaches a
// route-specific keyed cache and must not overwrite another page's path table.
export const STATIC_PATHS = [{ params: { lang: "en_US" } }, { params: { lang: "jp" } }];

export function getLangFromUrl(url: URL) {
    const pathname = url?.pathname ?? "";
    const [, lang] = pathname.split("/");
    if (lang in ui) return lang as keyof typeof ui;
    return defaultLang;
}

export function useTranslations(lang: keyof typeof ui) {
    return function t(key: keyof (typeof ui)[typeof defaultLang]) {
        return ui[lang][key] || ui[defaultLang][key];
    };
}
