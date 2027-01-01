# Harmonize logo

Two voices, one line. A green strand comes down from the left, runs across the middle and carries on down the right. An olive strand comes from the other side and passes behind it, so they share the same bar. Together they make an H. The small diamond in the bar is the point where they meet, the same diamond the app draws at the ends of its lines.

Everything is flat: solid shapes, square ends, 45 degree cuts, and one even gap where the strands cross.

## Files

- `mark.svg`: the full colour mark on a transparent background. Works on the dark page and the frost page. Use at 32 px and up.
- `mark-mono.svg`: one colour, takes `currentColor` when placed inline. Loaded with an `img` tag it is black. Use for print, stamps, and any place with only one ink.
- `lockup.svg`: the mark and the word. The word uses `currentColor`, so inline it follows the text colour. Loaded with an `img` tag it is black, for light backgrounds.
- `lockup-on-dark.svg`: the same, with the word in cream and the brighter olive, for dark backgrounds.
- `../favicon.svg`: the app icon. The same mark on a dark tile, with longer olive ends and no diamond, so it stays clear when tiny. Use below 32 px and for home screens.

The word is Big Shoulders at weight 700, turned into outlines, so no font is needed.

## Colours

- Green strand: `#12a574`
- Olive strand on dark, and in the icon: `#b2bc4f`
- Olive strand in `mark.svg` and `lockup.svg`: `#8f9936`, a deeper olive that also shows on a light page
- Icon tile: `#080c0a`, with a thin edge in `#374c30`
- Word: `#10201a` on light, `#f2f0e6` on dark

## Space and size

- Keep clear space around the mark and lockup equal to the width of one strand, which is 96 units in the 512 mark. `mark.svg` has 96 at the sides and 48 above and below, so add the rest yourself. The lockup files have no space built in.
- Smallest sizes: icon 16 px, mark and mono mark 32 px, lockup 20 px tall.

## Please do not

- Swap the two colours, flip or stretch the mark, or round its corners.
- Add a shadow, a glow, a gradient or a blur.
- Put the colour mark on a busy picture. Use the icon there.
