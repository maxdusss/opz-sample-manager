# chumz

**A sample manager for the teenage engineering OP-Z, in your browser.**
Send samples straight to the OP-Z over USB: no content mode, no reboot.

If chumz is useful to you, you can [support it on Ko-fi ☕](https://ko-fi.com/Q8R82CURR2).

> **Unofficial.** chumz is a personal project. It is not made, endorsed or supported by teenage engineering.
> It writes to your device: it backs up your settings before every write, but use it at your own risk
> (see the [license](LICENSE)). Keep your own backups.

Français : [README.fr.md](README.fr.md)

## Use it

Open the app in **Chrome or Edge** on a computer (it needs Web MIDI). Close the TE OP-Z app, zoon and any other tool
connected to the OP-Z, plug the OP-Z in over USB in **normal mode**, click **connect** and allow MIDI access.
The **demo** button runs everything against a simulated OP-Z, no device needed.

## Features

- **Direct USB sending**: samples go to the OP-Z live, no content mode, no reboot
- **Push to OP-Z**: changes queue up and are sent in one go, with a backup first and a full read-back
- **Slot grid** for all 80 slots, plus a reserve for installed sounds that aren't in a slot
- **Safe by design**: factory sounds are never erased, zoon engines stay locked
- **Kit builder**: 24 keys, trim, gain, reverse, normalize, 12 s budget meter, saved kits
- **2× speed trick** (MPC60 / SP-1200 style): half the space, lo-fi grit
- **Slicer**: auto-slices loops on transients (threshold, minimum gap, slice count), manual markers, keys play each slice
- **AI stem separation** (drums, bass, vocals, other), running locally in the browser
- **Synth sample editor**: start, end and loop points, root note detection, playable keyboard
- **Sampler**: record a browser tab, an audio input or a file on a spinning turntable you can scratch, with turntable pitch
- **Library**: Ableton-style browser for your own sample folders, with search, filters, preview and drag & drop
- **Screen**: live view of the OP-Z (tracks, steps, parameter locks, all sound parameters), editable in real time
- **Piano roll**: pencil and arrow tools (⌥-drag duplicates), scales, velocity and step length, live on the device
- **Custom engine names**: shows the names of zoon and community engines and their P1/P2 knobs
- **Sets**: save the whole slot layout and reload it later
- **Backups**: dated backups over USB or of the full disk, with a safe restore
- **Engine presets that stay**: writes the opz-synths engines' presets into the OP-Z's own user preset store (content mode), so a restart doesn't wipe them; hand-stored presets are kept
- English and French interface

## Develop

```
npm install
npm run dev     # http://localhost:5180
npm test
npm run build
```

Pushing to `main` builds and deploys the app to GitHub Pages (`.github/workflows/pages.yml`).
In the repo settings, set **Pages → Source** to **GitHub Actions** once.

On GitHub Pages, stem separation runs on WebGPU when available, otherwise on a single CPU thread (Pages can't send
the cross-origin isolation headers that multi-threading needs). `npm run dev` and `npm run preview` send them.

Code layout, the OP-Z file format and the disk rules are documented (in French) in [README.fr.md](README.fr.md).

## Credits and third-party code

- [OP-FREE](https://github.com/mutlisensor/op-free): its TypeScript core is vendored in `src/vendor/opz-core/` (MIT, see its LICENSE)
- [zoon](https://github.com/sinedied/zoon) and zoon community: `src/core/engines.json` lists their engines' names,
  short descriptions and knob names, so the screen can label them. No engine code is included.
- [demucs-web](https://github.com/timcsy/demucs-web) (MIT) and the HTDemucs model (MIT), downloaded from Hugging Face on first use
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT), [fflate](https://github.com/101arrowz/fflate) (MIT), [React](https://react.dev) (MIT)
- Inspired by [Galax-z](https://github.com/Luisga521/Galax-z)

OP-Z is a trademark of teenage engineering. chumz only talks to the device through its public USB and MIDI interfaces.

## License

[MIT](LICENSE) © 2026 Maxime Dussault
