import { createContext, useContext } from "react";

/**
 * True while the guided demo is on (open or minimised to its pill). The guide is
 * then the one progress tracker, so pages hide their own setup progress.
 */
export const GuidedContext = createContext(false);
export const useGuided = () => useContext(GuidedContext);
