import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Sandbox entrypoint for make.fun predicted-perps-week-01.
 * Copies the bound receipt PREDICTED.json from MAKEFUN_BOT_DIR into MAKEFUN_OUTPUT_DIR.
 */
function run(): void {
  const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const sourcePath: string = path.join(botDir, 'PREDICTED.json');
  const destPath: string = path.join(outputDir, 'PREDICTED.json');

  if (!existsSync(sourcePath)) {
    console.error(`[main.ts] Missing receipt file: ${sourcePath}`);
    process.exit(1);
  }

  try {
    // Ensure destination directory exists before copying the receipt.
    mkdirSync(outputDir, { recursive: true });
    copyFileSync(sourcePath, destPath);
    const stats = statSync(destPath);
    console.log(`[main.ts] Copied PREDICTED.json to ${destPath} (${stats.size} bytes)`);
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : String(error);
    console.error(`[main.ts] Failed to copy PREDICTED.json: ${message}`);
    process.exit(1);
  }
}

run();
