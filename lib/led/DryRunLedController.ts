import { rgbToHex } from '../utils/color.js';
import { BaseLedController, type BaseLedControllerOptions, type LedState } from './LedController.js';

/**
 * Dry-run LED backend used by default until the user probes `/sys/class/leds`
 * or configures custom shell commands for their specific iiyama signage model.
 * Logs every state transition cleanly without writing to hardware.
 */
export class DryRunLedController extends BaseLedController {
  constructor(options: BaseLedControllerOptions = {}) {
    super(options);
  }

  protected async applyPower(on: boolean, state: LedState): Promise<void> {
    if (on) {
      const hex = rgbToHex(state.r, state.g, state.b, true);
      this.log(
        `[DryRun LED] POWER ON -> rgb(${state.r}, ${state.g}, ${state.b}) ${hex} @ ${state.brightness}%`,
      );
    } else {
      this.log('[DryRun LED] POWER OFF');
    }
  }

  protected async applyColor(
    r: number,
    g: number,
    b: number,
    brightness: number,
  ): Promise<void> {
    const hex = rgbToHex(r, g, b, true);
    this.log(
      `[DryRun LED] SET COLOR -> rgb(${r}, ${g}, ${b}) ${hex} @ ${brightness}%`,
    );
  }
}
