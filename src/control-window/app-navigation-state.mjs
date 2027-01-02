import { createNavigationStateMachine, NAVIGATION_STATES } from "../shared/global-navigation-state.mjs";

export const navigationState = createNavigationStateMachine(NAVIGATION_STATES.MEDIA);
