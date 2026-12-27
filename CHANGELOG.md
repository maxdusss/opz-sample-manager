# Changelog

## Unreleased

### New
- **Tape.** A 4-track stereo tape recorder (5 minutes, like the OP-1's tape) that records the OP-Z's audio output over USB: punch-in recording on armed tracks while the others play, undo take, mute/solo/volume/pan, zoom, export each track or the mix.
- **Tape editing, Premiere style.** Drag to select across tracks; copy, cut, paste at the playhead, duplicate, delete (⌘C ⌘X ⌘V ⌘D ⌫); drag a selection to move it, ⌥-drag to duplicate it; ⌘Z undoes takes and edits (30 steps).
- **Tape cue points.** M drops a cue at the head (on the grid), up to 9; keys 1–9 jump to them, Shift ← → to the previous / next. Drag a cue on the ruler to move it, Alt-click or right-click to remove it. Cues show on the tape bar under the reels and are kept with the tape.
- **Tape winding on the arrow keys.** Hold → or ← to fast-forward or rewind: the speed climbs to ×12 and you hear the tape go by, sped up or backwards, muffled, with the motor and the mechanical clunks; let go and it slows down and stops (and plays again if it was playing). A tap jumps one bar (one second without the grid).
- **OP-Z sync for the tape.** With sync on, the tape starts and stops with the OP-Z's play button (read over USB, MIDI clock not needed). Press R and recording starts on the next play, on the next bar line; the half second before is kept so the first hit is never cut. Without the grid, bar 1 lands where the OP-Z started. Calibrate: record a kick on every beat, click calibrate, and the grid and the OP-Z delay line up on the hits.
- **Tape grid.** Bars and beats over the tracks, numbered bars on the ruler; selections, moves, ⌥-duplicates, clicks and pastes snap to bar, 1/4, 1/8 or 1/16 (G toggles, Shift drags freely). The tempo follows the OP-Z when it's connected, or type one in.
- **A drawn tape deck** in the middle of the tab: reels whose tape moves from one to the other, rollers, head, counter, armed tracks and input level.
- **Lossless FLAC.** The tape is compressed to FLAC as you record (a background worker, no glitches), kept in the browser, and exports as .flac or .wav.

### Fixed
- The synth tab no longer re-renders in a loop while hidden, which slowed the whole app.

## v0.2 (private beta)

### New
- **Engine presets that stay.** Backup → "engine presets" writes the presets of the opz-synths engines into the OP-Z's own user preset store (content mode), so a restart no longer wipes them. Presets you stored by hand are kept, the old file is downloaded first and the new one is read back.
- **Automation in the piano roll.** A lane under velocity sets one value per step (the OP-Z's parameter locks) for any sound parameter: filter, resonance, P1/P2 (named after the engine's knobs), envelope, pan… Drag to draw, ⌥-drag or right-click to erase, "clear" empties the lane.
- **Oscilloscope.** Top right of the screen tab: the OP-Z's audio output, live (Chrome asks for the microphone the first time).
- **Pick a track from chumz.** Clicking a track in the screen tab selects it on the OP-Z too.
- **Progress bar** for backups.

### Better
- **No more MIDI needed.** Knob moves on the OP-Z show up live without turning on its outgoing MIDI, and the playhead follows the project's tempo when there is no MIDI clock. The tempo is shown too.
- **⌥-drag duplicates a note** with every tool, not just the arrow; only the copy stays selected.
- **USB backup**: a stop button, the window can always be closed, and it gives up with a clear message after 60 s without an answer from the OP-Z.
- The engine catalog knows the latest zoon and community engines.

### Removed
- The brush tool in the piano roll (pencil and arrow remain).
- The "outgoing MIDI" and "MIDI clock" hints, no longer needed.

### Not yet tested on an OP-Z
The engine presets, the automation lane, the oscilloscope and the clockless playhead: feedback welcome in the [issues](https://github.com/maxdusss/opz-sample-manager/issues).

## v0.1 (private beta)

First beta: direct USB sending, push to OP-Z, kit builder, slicer, AI stem separation, synth sample editor, sampler, library, live screen with piano roll, sets and backups. See the [release notes](https://github.com/maxdusss/opz-sample-manager/releases).
