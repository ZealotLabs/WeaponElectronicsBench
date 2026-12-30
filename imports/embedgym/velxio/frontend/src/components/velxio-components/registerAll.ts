/**
 * registerAll.ts — side-effect import that defines every Velxio custom element.
 *
 * This is the single canonical list. Import it from any entry point that
 * renders the canvas (`main.tsx`, the testbench harness) rather than repeating
 * the imports there: a tagName missing from an entry point still resolves in
 * metadata, so the component renders as an inert unknown element — pins, label
 * and part simulation all keep working while the body is invisible, which is a
 * hard failure mode to spot.
 */

import './IC74HC595';
import './LogicGateElements';
import './TransistorElements';
import './OpAmpElements';
import './PowerElements';
import './DiodeElements';
import './RelayElements';
import './LogicICElements';
import './MotorDriverElements';
import './FlipFlopElements';
import './RaspberryPi3Element';
import './Bmp280Element';
import './EPaperElement';
import './Ssd1306I2cElement';

// EmbedGym's elements (parts/elements/ beside this submodule).
import '@parts/elements';
