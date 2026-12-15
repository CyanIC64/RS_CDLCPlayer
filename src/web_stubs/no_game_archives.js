// The web edition's stand-in for psarc.js and js/sng.js (build.mjs --web).
//
// The web edition opens song packs and charts only - never game archives - so it ships no code for them: no
// archive reader, no chart decrypter, and none of the game's keys those need. Every name the converter imports
// from the two files is here, and refuses.
const refuse = () => {
  throw new Error("this edition of Play Song does not open game archives (.psarc)");
};
export class Psarc {
  constructor() { refuse(); }
}
export async function inflateZlib() { refuse(); }
export async function decryptSng() { refuse(); }
export async function sngIsSigned() { return false; }
export async function readSng() { refuse(); }
export function sngToArrangement() { refuse(); }
