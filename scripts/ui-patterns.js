import { checkPattern } from "@ui-sdk/core/testing";

globalThis.verifyWorkspace = () => checkPattern(document.querySelector(".workspace-nav"), "tabs");

globalThis.verifyMenu = () => checkPattern(document.querySelector("#sidebar"), "disclosure");

globalThis.verifyManualToc = () =>
  checkPattern(document.querySelector("#manual-rail"), "disclosure");
