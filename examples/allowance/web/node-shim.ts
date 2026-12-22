/** Browser stand-ins for the Node built-ins the SDK imports but this page never needs. */
export const getDefaultAutoSelectFamilyAttemptTimeout = () => 250;
export const setDefaultAutoSelectFamilyAttemptTimeout = () => {};
const unavailable = () => {
  throw new Error("not available in the browser");
};
export const createHmac = unavailable;
export const existsSync = unavailable;
export const readFileSync = unavailable;
export const writeFileSync = unavailable;
