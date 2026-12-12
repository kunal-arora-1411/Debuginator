export const THEME_KEY = "bb-theme";

/**
 * Runs before first paint (inlined in <head>) so the saved/system theme is
 * applied without a flash of the wrong one.
 */
export const themeBootScript = `(function(){try{var t=localStorage.getItem("${THEME_KEY}");if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t}catch(e){}})()`;
