import { removeBackground } from "../../../lib/removeBackground";

// The first request on a fresh Vercel instance downloads the AI models (~350 MB),
// so allow the full 5 minutes. (Runs on Node, the default runtime.)
export const maxDuration = 300;

const MAX_BYTES = 25 * 1024 * 1024;

// POST an image as multipart/form-data (field "image") -> PNG with a transparent background.
export async function POST(request) {
  let file;
  try {
    const form = await request.formData();
    file = form.get("image");
  } catch {
    return Response.json({ error: "Send the photo as form-data in the 'image' field" }, { status: 400 });
  }
  if (!file || typeof file === "string") {
    return Response.json({ error: "No image uploaded" }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return Response.json({ error: "Image is larger than 25 MB" }, { status: 413 });
  }

  try {
    const png = await removeBackground(Buffer.from(await file.arrayBuffer()));
    return new Response(png, {
      headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
    });
  } catch (err) {
    console.error("[remove-bg]", err);
    return Response.json({ error: err.message || "Background removal failed" }, { status: 500 });
  }
}
