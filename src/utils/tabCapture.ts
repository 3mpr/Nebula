// Capture a still image of what the user shares via the browser's own
// screen/tab picker, for attaching to AI chat. DOM serialization of tab
// documents was tried first, but Chrome taints canvases drawn from
// foreignObject SVGs, so the picker capture is the reliable path: the user
// picks the Superfission tab (or a window/screen) and we grab one frame.

export async function captureTabImage(): Promise<string> {
	if (!navigator.mediaDevices?.getDisplayMedia) {
		throw new Error("Screen sharing is not available in this browser.");
	}
	const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 }, audio: false });
	try {
		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		video.srcObject = stream;
		await new Promise<void>((resolve, reject) => {
			video.onloadedmetadata = () => resolve();
			video.onerror = () => reject(new Error("Could not read the shared screen."));
		});
		await video.play().catch(() => {});
		const sourceWidth = video.videoWidth || 1;
		const sourceHeight = video.videoHeight || 1;
		const scale = Math.min(1, 1280 / sourceWidth);
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(sourceWidth * scale));
		canvas.height = Math.max(1, Math.round(sourceHeight * scale));
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Image capture is not available in this browser.");
		context.drawImage(video, 0, 0, canvas.width, canvas.height);
		return canvas.toDataURL("image/jpeg", 0.85);
	} finally {
		stream.getTracks().forEach((track) => track.stop());
	}
}
