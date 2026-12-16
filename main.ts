// Runs the auto-matching job for one company and prints a summary.
//
//   npm start               -> the seed's company (900997767)
//   npm start -- 812345678  -> another company
//
// Exit code: 0 when the run is saved, 1 when it is not (nothing is saved then,
// so running it again is always safe).

import { db } from './src/db';
import { AlreadyRunningError, runAutoMatching, UnknownCompanyError } from './src/auto-match';

const DEFAULT_SIREN = '900997767';

async function main(): Promise<number> {
  const siren = process.argv[2] ?? DEFAULT_SIREN;
  if (!/^\d{9}$/.test(siren)) {
    console.error(`A SIREN is 9 digits, got "${siren}".`);
    return 1;
  }

  const started = Date.now();
  try {
    const s = await runAutoMatching(db, siren);
    console.log(`Auto-matching for SIREN ${siren}, in ${Date.now() - started} ms:`);
    console.log(`  ${s.considered} transactions to match`);
    console.log(`  ${s.matched} matched (${s.matchedByReference} of them thanks to the reference)`);
    console.log(`  ${s.ambiguous} left for review: several possible invoices, stored in match_candidate`);
    console.log(`  ${s.otherSupplier} not matched: the label names another supplier`);
    console.log(`  ${s.noCandidate} not matched: no invoice with this amount and date`);
    console.log(`  ${s.duplicates} bank lines flagged as imported twice`);
    return 0;
  } catch (error) {
    if (error instanceof AlreadyRunningError || error instanceof UnknownCompanyError) {
      console.error(error.message);
    } else {
      console.error('Auto-matching failed, nothing was saved:', error);
    }
    return 1;
  }
}

main()
  .then(async (code) => {
    await db.end();
    process.exitCode = code;
  })
  .catch(async (error) => {
    console.error(error);
    await db.end();
    process.exitCode = 1;
  });
