// DocumentTheme.swift owns the palette values and their channel order.
const CHANNELS = ["bg","bgElevated","codeBg","codeFg","text","muted","border","accent","danger","success","warn"];
const palettes = {
  catppuccinLatte: ["#EFF1F5", "#CCD0DA", "#E6E9EF", "#4C4F69", "#4C4F69", "#6C6F85", "#ACB0BE", "#1E66F5", "#D20F39", "#40A02B", "#DF8E1D"],
  catppuccinFrappe: ["#303446", "#414559", "#292C3C", "#C6D0F5", "#C6D0F5", "#A5ADCE", "#626880", "#8CAAEE", "#E78284", "#A6D189", "#E5C890"],
  catppuccinMacchiato: ["#24273A", "#363A4F", "#1E2030", "#CAD3F5", "#CAD3F5", "#A5ADCB", "#5B6078", "#8AADF4", "#ED8796", "#A6DA95", "#EED49F"],
  catppuccinMocha: ["#1E1E2E", "#313244", "#181825", "#CDD6F4", "#CDD6F4", "#A6ADC8", "#585B70", "#89B4FA", "#F38BA8", "#A6E3A1", "#F9E2AF"],
  dracula: ["#282A36", "#44475A", "#21222C", "#F8F8F2", "#F8F8F2", "#6272A4", "#44475A", "#BD93F9", "#FF5555", "#50FA7B", "#F1FA8C"],
  nord: ["#2E3440", "#3B4252", "#3B4252", "#D8DEE9", "#D8DEE9", "#4C566A", "#434C5E", "#88C0D0", "#BF616A", "#A3BE8C", "#EBCB8B"],
  gruvboxLight: ["#FBF1C7", "#F2E5BC", "#EBDBB2", "#3C3836", "#3C3836", "#7C6F64", "#D5C4A1", "#076678", "#9D0006", "#79740E", "#B57614"],
  gruvboxDark: ["#282828", "#3C3836", "#32302F", "#EBDBB2", "#EBDBB2", "#A89984", "#504945", "#458588", "#CC241D", "#98971A", "#D79921"],
  solarizedLight: ["#FDF6E3", "#EEE8D5", "#EEE8D5", "#586E75", "#657B83", "#93A1A1", "#EEE8D5", "#268BD2", "#DC322F", "#859900", "#B58900"],
  solarizedDark: ["#002B36", "#073642", "#073642", "#93A1A1", "#93A1A1", "#657B83", "#586E75", "#268BD2", "#DC322F", "#859900", "#B58900"],
  oneDark: ["#282C34", "#2C323C", "#21252B", "#ABB2BF", "#ABB2BF", "#5C6370", "#3E4451", "#61AFEF", "#E06C75", "#98C379", "#E5C07B"],
  tokyoNight: ["#1A1B26", "#292E42", "#16161E", "#C0CAF5", "#C0CAF5", "#565F89", "#414868", "#7AA2F7", "#F7768E", "#9ECE6A", "#E0AF68"],
  rosePine: ["#191724", "#1F1D2E", "#26233A", "#E0DEF4", "#E0DEF4", "#6E6A86", "#524F67", "#C4A7E7", "#EB6F92", "#9CCFD8", "#F6C177"],
  monokai: ["#272822", "#3E3D32", "#1E1F1C", "#F8F8F2", "#F8F8F2", "#75715E", "#49483E", "#A6E22E", "#F92672", "#A6E22E", "#E6DB74"],
};
const lightVariants = {
  dracula: ["#FFFBEB", "#EFEDDC", "#ECE9DF", "#1F1F1F", "#1F1F1F", "#6C664B", "#CECCC0", "#644AC9", "#CB3A2A", "#14710A", "#846E15"],
  nord: ["#ECEFF4", "#E5E9F0", "#E5E9F0", "#2E3440", "#2E3440", "#4C566A", "#D8DEE9", "#5E81AC", "#BF616A", "#A3BE8C", "#EBCB8B"],
  oneDark: ["#FAFAFA", "#EAEBEB", "#EAEBEB", "#383A42", "#383A42", "#696C77", "#DBDBDC", "#4078F2", "#E45649", "#50A14F", "#B76B01"],
  tokyoNight: ["#E1E2E7", "#C4C8DA", "#D0D5E3", "#3760BF", "#3760BF", "#68709A", "#B4B5B9", "#2E7DE9", "#F52A65", "#587539", "#8C6C3E"],
  rosePine: ["#FAF4ED", "#FFFAF3", "#F2E9E1", "#464261", "#464261", "#797593", "#DFDAD9", "#907AA9", "#B4637A", "#56949F", "#EA9D34"],
  monokai: ["#FAF8F0", "#EFEDE2", "#EFEDE2", "#272822", "#272822", "#75715E", "#D6D3C4", "#5F8F00", "#C4145A", "#5F8F00", "#8A7F1F"],
};

const asPalette = (values) => Object.fromEntries(CHANNELS.map((key, i) => [key, values[i]]));
export const THEME_PALETTES = Object.fromEntries(Object.entries(palettes).map(([key, values]) => [key, asPalette(values)]));
export const LIGHT_PALETTES = Object.fromEntries(Object.entries(lightVariants).map(([key, values]) => [key, asPalette(values)]));
