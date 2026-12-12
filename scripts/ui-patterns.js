import { checkPattern } from "@ui-sdk/core/testing";

globalThis.verifyWorkspace = () => checkPattern(document.querySelector(".workspace-nav"), "tabs");
