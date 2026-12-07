// The configured default is a public remote Wisp, so it works for both static
// and server deployments without requiring a same-origin /wisp/ endpoint.
export function chooseWispServer(saved: string | null | undefined): string {
	return saved || 'default';
}

export async function resolveDefaultWisp(
	coreUrl: string,
	ping: (url: string) => Promise<boolean>,
	generate: () => Promise<string>,
	saveSelection: (choice: string) => void
): Promise<string> {
	if (await ping(coreUrl)) return coreUrl;
	const generatedUrl = await generate();
	saveSelection('generated');
	return generatedUrl;
}
