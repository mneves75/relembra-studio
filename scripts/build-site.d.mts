export function minifyCss(css: string): string;
export function buildSiteCss(): string;
export function buildSiteJs(): Promise<string>;
export function verifySiteReferences(html: string): string[];
