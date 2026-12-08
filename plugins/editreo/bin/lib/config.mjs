// Public plugin settings. Safe to publish: no secrets here.
// API_BASE: the deployed license Worker URL. PUBLIC_KEY_X: from tools/keys/public-key.txt.
export const API_BASE = process.env.EDITREO_API_BASE || "https://studio-seven-license.studioseven.workers.dev";
export const PUBLIC_KEY_X = "GsxqYVjM09b6jxBtHhOW_njJJw9uoShLDzW2lB1kFcg"; // public verify key, not a secret

export const STYLES = {
  "lumen-cinematic": "Lumen Cinematic",
  "lumen-noir": "Lumen Noir",
  "pixel-pop": "Pixel Pop",
  "skyline-stance": "Skyline Stance",
  "neon-frame": "Neon Frame",
  "premium-gold": "Premium Gold",
  "night-lime": "Night Lime",
  "sky-theme": "Sky Theme",
  "mono-motion": "Mono Motion",
  "2d-stick-figure": "Stick Figure",
  "preview-3d-explainer": "3D Explainer",
  "realestate-pink": "RealEstate Pink",
  "minimalist-black-lines": "Black Lines",
  "text-fx": "Text FX",
  "cyan-pop": "Cyan Pop",
  "serif-red": "Serif Red",
  "documentary-reel-1": "Documentary Reel",
  "white-stack": "White Stack",
  captions: "Captions (bonus)",
  "cut-pauses": "Cut Pauses (bonus)",
  shorts: "Shorts (bonus)",
};
