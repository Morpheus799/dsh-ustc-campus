import { CampusInputError } from './faults.mjs';

// Cancel the old owner's work before discarding any snapshots. Unloading
// cancels work too, but keeps the persisted owner and data for the next run.
export function createAccountLifecycle({ clearDrafts, clearPersonalData }) {
  let epoch = 0;
  let controller = new AbortController();

  function cancel() {
    epoch++;
    controller.abort();
    clearDrafts();
  }

  async function read(operation, message = '学校账号已切换，请重新查询。') {
    const started = epoch;
    const result = await operation();
    if (started !== epoch) throw new CampusInputError(message);
    return result;
  }

  async function refreshOnVerified(operation, refresh) {
    const started = epoch;
    const result = await operation;
    if (started === epoch && result.state === 'verified') refresh(result);
    return result;
  }

  return {
    currentEpoch: () => epoch,
    get signal() { return controller.signal; },
    read, refreshOnVerified,
    invalidate() {
      cancel();
      controller = new AbortController();
      clearPersonalData();
    },
    close: cancel
  };
}
