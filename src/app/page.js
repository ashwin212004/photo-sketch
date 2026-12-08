import LivingAsciiPortrait from "./LivingAsciiPortrait";

// To use a different default photo, put it in /public and change `src` below.
// You can also swap the photo at runtime: "Change photo" button, drag & drop,
// paste (Ctrl+V), or open the page with ?img=/your-photo.jpg
export default function Home() {
  return <LivingAsciiPortrait src="/portrait.png" />;
}
