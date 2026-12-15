import { ProcedureStop, refusal } from './common.mjs'

/** Keep the first STOP available to the procedure when a check runs outside runPhase. */
export async function observeProcedureStop(phase, latchStop, run) {
  try { return await run() }
  catch (error) {
    let failure = new ProcedureStop(phase, 'check failed') // guard: procedure-observe-foreign
    if (error instanceof ProcedureStop) failure = error // guard: procedure-observe-keep-stop
    else if (error instanceof Error && error.message.startsWith('STOP ')) failure.message = error.message // guard: procedure-observe-stop-text
    const latched = latchStop(failure)
    if (latched != null && !(latched instanceof Error)) refusal('procedure', 'invalid latch result') // guard: procedure-observe-latch-result
    throw latched ?? failure // guard: procedure-observe-stop
  }
}
