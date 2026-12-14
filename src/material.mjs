import { agendaStyles } from './client/agenda-style.mjs';
import { feedStyles } from './client/feed-style.mjs';

const STYLE_ID = 'ustc-campus-md3-styles';

// The course palette is independent of semantic exam, activity, and note colors.
const coursePalette = [
  ['#005AC1', '#D8E2FF', '#001A41', '#ADC6FF', '#004494', '#D8E2FF'],
  ['#006A64', '#A4F2E8', '#00201E', '#83D5CC', '#00504C', '#A4F2E8'],
  ['#146C43', '#BDF2D0', '#00210F', '#7BDBA4', '#00522F', '#BDF2D0'],
  ['#3F6B00', '#DCEEBD', '#101F00', '#B7E07F', '#2E5000', '#DFF3BE'],
  ['#8A4F00', '#FFDDBE', '#2C1600', '#FFB877', '#6E3C00', '#FFDDBE'],
  ['#6B538C', '#EDDCFF', '#250E44', '#D7BAFA', '#523B72', '#EDDCFF'],
  ['#8B3F68', '#FFD8EA', '#3A0A24', '#FFB0D3', '#6E2A50', '#FFD8EA'],
  ['#4A5A72', '#DDE4F5', '#121C2B', '#B9C6DF', '#33415A', '#DDE4F5']
];

// Page, panel and raised surfaces, then a contrasting action color, container pair and secondary container pair in each mode.
// Calendar and status colors keep their own semantic roles.
const themePalettes = {
  cobalt: {
    page: '#F3F6FD', panel: '#E7EFFD', raised: '#DCE7F9',
    darkPage: '#141B28', darkPanel: '#1B2638', darkRaised: '#26354D',
    action: '#005AC1', darkAction: '#ADC6FF',
    onAction: '#FFFFFF', darkOnAction: '#002E69',
    container: '#D8E2FF', darkContainer: '#004494',
    onContainer: '#001A41', darkOnContainer: '#D8E2FF',
    secContainer: '#D7E2FF', darkSecContainer: '#3B475F',
    onSecContainer: '#0F1B32', darkOnSecContainer: '#D7E2FF'
  },
  paper: {
    page: '#F7F5F0', panel: '#EFEBE3', raised: '#E5E0D4',
    darkPage: '#1B1A16', darkPanel: '#25231D', darkRaised: '#322F27',
    action: '#675940', darkAction: '#D6C6A6',
    onAction: '#FFFFFF', darkOnAction: '#352D1E',
    container: '#EDE1CE', darkContainer: '#4E422E',
    onContainer: '#221B0D', darkOnContainer: '#EDE1CE',
    secContainer: '#E5E0D4', darkSecContainer: '#3D382E',
    onSecContainer: '#221D15', darkOnSecContainer: '#E5E0D4'
  },
  celadon: {
    page: '#F2F6F4', panel: '#E3EDE7', raised: '#D4E4DC',
    darkPage: '#151D1A', darkPanel: '#1E2A25', darkRaised: '#293931',
    action: '#3C6654', darkAction: '#9FCDB7',
    onAction: '#FFFFFF', darkOnAction: '#0F3727',
    container: '#CFE9DC', darkContainer: '#264E3D',
    onContainer: '#082117', darkOnContainer: '#CFE9DC',
    secContainer: '#D4E4DC', darkSecContainer: '#2E4037',
    onSecContainer: '#112019', darkOnSecContainer: '#D4E4DC'
  },
  forest: {
    page: '#F3F8EF', panel: '#E7F2E1', raised: '#DBECD2',
    darkPage: '#171D15', darkPanel: '#202C1C', darkRaised: '#2B3B25',
    action: '#35642D', darkAction: '#A9D39A',
    onAction: '#FFFFFF', darkOnAction: '#14380E',
    container: '#CBEBBF', darkContainer: '#214C1A',
    onContainer: '#092106', darkOnContainer: '#CBEBBF',
    secContainer: '#DBECD2', darkSecContainer: '#2C3F27',
    onSecContainer: '#12210E', darkOnSecContainer: '#DBECD2'
  },
  matcha: {
    page: '#F5F6EC', panel: '#EAEDDA', raised: '#DFE3C8',
    darkPage: '#1A1C13', darkPanel: '#25291A', darkRaised: '#323823',
    action: '#58622C', darkAction: '#C1CE87',
    onAction: '#FFFFFF', darkOnAction: '#2A3306',
    container: '#E2EBB7', darkContainer: '#414B19',
    onContainer: '#171C02', darkOnContainer: '#E2EBB7',
    secContainer: '#DFE3C8', darkSecContainer: '#383D24',
    onSecContainer: '#191D0B', darkOnSecContainer: '#DFE3C8'
  },
  clay: {
    page: '#FAF4F0', panel: '#F2E5DD', raised: '#E9D6CA',
    darkPage: '#201813', darkPanel: '#2E211A', darkRaised: '#3E2D23',
    action: '#824F3A', darkAction: '#EDB69B',
    onAction: '#FFFFFF', darkOnAction: '#4B2514',
    container: '#FFDBC9', darkContainer: '#673925',
    onContainer: '#301306', darkOnContainer: '#FFDBC9',
    secContainer: '#E9D6CA', darkSecContainer: '#463329',
    onSecContainer: '#261810', darkOnSecContainer: '#E9D6CA'
  },
  ink: {
    page: '#F4F5F4', panel: '#E8EAE8', raised: '#DBDFDC',
    darkPage: '#171A18', darkPanel: '#212523', darkRaised: '#2D3330',
    action: '#455B51', darkAction: '#B0C9BD',
    onAction: '#FFFFFF', darkOnAction: '#1B332A',
    container: '#D3E6DD', darkContainer: '#30473D',
    onContainer: '#0C2018', darkOnContainer: '#D3E6DD',
    secContainer: '#DBDFDC', darkSecContainer: '#313935',
    onSecContainer: '#161E1A', darkOnSecContainer: '#DBDFDC'
  },
  slate: {
    page: '#F4F6F8', panel: '#E9EEF3', raised: '#DEE5ED',
    darkPage: '#191C22', darkPanel: '#242A32', darkRaised: '#303944',
    action: '#4C5D73', darkAction: '#B3C7E1',
    onAction: '#FFFFFF', darkOnAction: '#1D2F44',
    container: '#D6E3F4', darkContainer: '#34465B',
    onContainer: '#0D1C2E', darkOnContainer: '#D6E3F4',
    secContainer: '#DEE5ED', darkSecContainer: '#323C48',
    onSecContainer: '#141D28', darkOnSecContainer: '#DEE5ED'
  }
};

export const material = `
/* ==========================================================================
   USTC Campus Workbench v2 — Material Design 3 Tokens & Component Styles
   Seed Color: #005AC1 (USTC Cobalt Blue)
   ========================================================================== */

.uc-workbench,
.uc-card-root {
  color-scheme: light dark;

  /* Raw Light / Dark Palette Tokens (Seed #005AC1) */
  --uc-l-primary: #005AC1;
  --uc-d-primary: #ADC6FF;
  --uc-l-on-primary: #FFFFFF;
  --uc-d-on-primary: #002E69;
  --uc-l-primary-container: #D8E2FF;
  --uc-d-primary-container: #004494;
  --uc-l-on-primary-container: #001A41;
  --uc-d-on-primary-container: #D8E2FF;

  --uc-l-secondary: #535E78;
  --uc-d-secondary: #BBC6E4;
  --uc-l-on-secondary: #FFFFFF;
  --uc-d-on-secondary: #253048;
  --uc-l-secondary-container: #D7E2FF;
  --uc-d-secondary-container: #3B475F;
  --uc-l-on-secondary-container: #0F1B32;
  --uc-d-on-secondary-container: #D7E2FF;

  --uc-l-tertiary: #6B538C;
  --uc-d-tertiary: #D7BAFA;
  --uc-l-on-tertiary: #FFFFFF;
  --uc-d-on-tertiary: #3B255A;
  --uc-l-tertiary-container: #EDDCFF;
  --uc-d-tertiary-container: #523B72;
  --uc-l-on-tertiary-container: #250E44;
  --uc-d-on-tertiary-container: #EDDCFF;

  --uc-l-error: #BA1A1A;
  --uc-d-error: #FFB4AB;
  --uc-l-on-error: #FFFFFF;
  --uc-d-on-error: #690005;
  --uc-l-error-container: #FFDAD6;
  --uc-d-error-container: #93000A;
  --uc-l-on-error-container: #410002;
  --uc-d-on-error-container: #FFDAD6;

  /* Harmonized Semantic Roles (Success / Warning) */
  --uc-l-success: #146C43;
  --uc-d-success: #79DBA2;
  --uc-l-on-success: #FFFFFF;
  --uc-d-on-success: #00391F;
  --uc-l-success-container: #B9F2CE;
  --uc-d-success-container: #00522F;
  --uc-l-on-success-container: #002110;
  --uc-d-on-success-container: #B9F2CE;

  --uc-l-warning: #8A5300;
  --uc-d-warning: #FFB95C;
  --uc-l-on-warning: #FFFFFF;
  --uc-d-on-warning: #492900;
  --uc-l-warning-container: #FFDDB6;
  --uc-d-warning-container: #683D00;
  --uc-l-on-warning-container: #2B1700;
  --uc-d-on-warning-container: #FFDDB6;

  /* Calendar exam palette */
  --uc-l-exam: #705900;
  --uc-d-exam: #FFDA57;
  --uc-l-exam-container: #FFE789;
  --uc-d-exam-container: #554500;
  --uc-l-on-exam-container: #251A00;
  --uc-d-on-exam-container: #FFE789;

  /* Stable tonal pairs for course blocks, independent of semantic event roles. */
${coursePalette.map(([accent, fill, text, darkAccent, darkFill, darkText], slot) => `
  --md-sys-color-course-${slot}-accent: ${accent};
  --md-sys-color-course-${slot}-container: ${fill};
  --md-sys-color-on-course-${slot}-container: ${text};
  --md-sys-color-course-${slot}-accent: light-dark(${accent}, ${darkAccent});
  --md-sys-color-course-${slot}-container: light-dark(${fill}, ${darkFill});
  --md-sys-color-on-course-${slot}-container: light-dark(${text}, ${darkText});`).join('\n')}

  /* Surface & Neutral Hierarchy */
  --uc-l-surface: #F9F9FF;
  --uc-d-surface: #11131A;
  --uc-l-surface-dim: #D9DAE3;
  --uc-d-surface-dim: #11131A;
  --uc-l-surface-bright: #F9F9FF;
  --uc-d-surface-bright: #373941;
  --uc-l-surface-container-lowest: #FFFFFF;
  --uc-d-surface-container-lowest: #0C0E14;
  --uc-l-surface-container-low: #F3F3FC;
  --uc-d-surface-container-low: #191B22;
  --uc-l-surface-container: #EDEEF7;
  --uc-d-surface-container: #1D2027;
  --uc-l-surface-container-high: #E7E8F1;
  --uc-d-surface-container-high: #282A31;
  --uc-l-surface-container-highest: #E1E2EB;
  --uc-d-surface-container-highest: #33353C;

  --uc-l-on-surface: #191B22;
  --uc-d-on-surface: #E2E2EC;
  --uc-l-on-surface-variant: #444753;
  --uc-d-on-surface-variant: #C4C6D4;

  --uc-l-outline: #747784;
  --uc-d-outline: #8E909E;
  --uc-l-outline-variant: #C4C6D4;
  --uc-d-outline-variant: #444753;

  --uc-l-inverse-surface: #2E3038;
  --uc-d-inverse-surface: #E2E2EC;
  --uc-l-inverse-on-surface: #F0F0F9;
  --uc-d-inverse-on-surface: #2E3038;
  --uc-l-inverse-primary: #ADC6FF;
  --uc-d-inverse-primary: #005AC1;

  --uc-l-scrim: rgba(12, 16, 28, 0.45);
  --uc-d-scrim: rgba(4, 6, 12, 0.65);

  --uc-l-shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.08), 0 1px 3px 1px rgba(15, 23, 42, 0.06);
  --uc-d-shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.45), 0 1px 2px rgba(0, 0, 0, 0.35);
  --uc-l-shadow-md: 0 2px 8px 2px rgba(15, 23, 42, 0.1), 0 1px 3px rgba(15, 23, 42, 0.08);
  --uc-d-shadow-md: 0 4px 12px 2px rgba(0, 0, 0, 0.52), 0 1px 4px rgba(0, 0, 0, 0.4);
  --uc-l-shadow-lg: 0 8px 24px 4px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.08);
  --uc-d-shadow-lg: 0 12px 28px 4px rgba(0, 0, 0, 0.6), 0 3px 8px rgba(0, 0, 0, 0.45);

  /* Fallback Light Defaults */
  --md-sys-color-primary: var(--uc-l-primary);
  --md-sys-color-on-primary: var(--uc-l-on-primary);
  --md-sys-color-primary-container: var(--uc-l-primary-container);
  --md-sys-color-on-primary-container: var(--uc-l-on-primary-container);
  --md-sys-color-secondary: var(--uc-l-secondary);
  --md-sys-color-on-secondary: var(--uc-l-on-secondary);
  --md-sys-color-secondary-container: var(--uc-l-secondary-container);
  --md-sys-color-on-secondary-container: var(--uc-l-on-secondary-container);
  --md-sys-color-tertiary: var(--uc-l-tertiary);
  --md-sys-color-on-tertiary: var(--uc-l-on-tertiary);
  --md-sys-color-tertiary-container: var(--uc-l-tertiary-container);
  --md-sys-color-on-tertiary-container: var(--uc-l-on-tertiary-container);
  --md-sys-color-error: var(--uc-l-error);
  --md-sys-color-on-error: var(--uc-l-on-error);
  --md-sys-color-error-container: var(--uc-l-error-container);
  --md-sys-color-on-error-container: var(--uc-l-on-error-container);
  --md-sys-color-success: var(--uc-l-success);
  --md-sys-color-on-success: var(--uc-l-on-success);
  --md-sys-color-success-container: var(--uc-l-success-container);
  --md-sys-color-on-success-container: var(--uc-l-on-success-container);
  --md-sys-color-warning: var(--uc-l-warning);
  --md-sys-color-on-warning: var(--uc-l-on-warning);
  --md-sys-color-warning-container: var(--uc-l-warning-container);
  --md-sys-color-on-warning-container: var(--uc-l-on-warning-container);
  --md-sys-color-exam: var(--uc-l-exam);
  --md-sys-color-exam-container: var(--uc-l-exam-container);
  --md-sys-color-on-exam-container: var(--uc-l-on-exam-container);
  --md-sys-color-surface: var(--uc-l-surface);
  --md-sys-color-surface-dim: var(--uc-l-surface-dim);
  --md-sys-color-surface-bright: var(--uc-l-surface-bright);
  --md-sys-color-surface-container-lowest: var(--uc-l-surface-container-lowest);
  --md-sys-color-surface-container-low: var(--uc-l-surface-container-low);
  --md-sys-color-surface-container: var(--uc-l-surface-container);
  --md-sys-color-surface-container-high: var(--uc-l-surface-container-high);
  --md-sys-color-surface-container-highest: var(--uc-l-surface-container-highest);
  --md-sys-color-on-surface: var(--uc-l-on-surface);
  --md-sys-color-on-surface-variant: var(--uc-l-on-surface-variant);
  --md-sys-color-outline: var(--uc-l-outline);
  --md-sys-color-outline-variant: var(--uc-l-outline-variant);
  --md-sys-color-inverse-surface: var(--uc-l-inverse-surface);
  --md-sys-color-inverse-on-surface: var(--uc-l-inverse-on-surface);
  --md-sys-color-inverse-primary: var(--uc-l-inverse-primary);
  --md-sys-color-scrim: var(--uc-l-scrim);
  --uc-shadow-sm: var(--uc-l-shadow-sm);
  --uc-shadow-md: var(--uc-l-shadow-md);
  --uc-shadow-lg: var(--uc-l-shadow-lg);

  /* Typography */
  --md-ref-typeface-brand: 'Roboto Flex', 'Roboto', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, -apple-system, sans-serif;
  --md-ref-typeface-plain: 'Roboto Flex', 'Roboto', 'PingFang SC', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, -apple-system, sans-serif;

  --md-sys-typescale-headline-small-size: 1.375rem;
  --md-sys-typescale-headline-small-lh: 1.875rem;
  --md-sys-typescale-title-large-size: 1.25rem;
  --md-sys-typescale-title-large-lh: 1.75rem;
  --md-sys-typescale-title-medium-size: 1rem;
  --md-sys-typescale-title-medium-lh: 1.5rem;
  --md-sys-typescale-title-small-size: 0.875rem;
  --md-sys-typescale-title-small-lh: 1.25rem;
  --md-sys-typescale-body-large-size: 0.9375rem;
  --md-sys-typescale-body-large-lh: 1.4375rem;
  --md-sys-typescale-body-medium-size: 0.875rem;
  --md-sys-typescale-body-medium-lh: 1.3125rem;
  --md-sys-typescale-body-small-size: 0.75rem;
  --md-sys-typescale-body-small-lh: 1.0625rem;
  --md-sys-typescale-label-large-size: 0.875rem;
  --md-sys-typescale-label-large-lh: 1.25rem;
  --md-sys-typescale-label-medium-size: 0.75rem;
  --md-sys-typescale-label-medium-lh: 1rem;
  --md-sys-typescale-label-small-size: 0.6875rem;
  --md-sys-typescale-label-small-lh: 0.9375rem;

  /* Shape */
  --md-sys-shape-corner-none: 0px;
  --md-sys-shape-corner-extra-small: 4px;
  --md-sys-shape-corner-small: 8px;
  --md-sys-shape-corner-medium: 12px;
  --md-sys-shape-corner-large: 16px;
  --md-sys-shape-corner-extra-large: 28px;
  --md-sys-shape-corner-full: 9999px;

  /* Motion */
  --md-sys-motion-easing-emphasized: cubic-bezier(0.2, 0, 0, 1);
  --md-sys-motion-easing-emphasized-decelerate: cubic-bezier(0.05, 0.7, 0.1, 1);
  --md-sys-motion-easing-emphasized-accelerate: cubic-bezier(0.3, 0, 0.8, 0.15);
  --md-sys-motion-easing-standard: cubic-bezier(0.2, 0, 0, 1);
  --md-sys-motion-duration-short2: 100ms;
  --md-sys-motion-duration-short3: 150ms;
  --md-sys-motion-duration-short4: 200ms;
  --md-sys-motion-duration-medium1: 250ms;
  --md-sys-motion-duration-medium2: 300ms;
  --md-sys-motion-duration-medium4: 400ms;

  font-family: var(--md-ref-typeface-plain);
  font-size: var(--md-sys-typescale-body-medium-size);
  line-height: var(--md-sys-typescale-body-medium-lh);
  color: var(--md-sys-color-on-surface);
  accent-color: var(--md-sys-color-primary);
}

@media (prefers-color-scheme: dark) {
  .uc-workbench,
  .uc-card-root {
    --md-sys-color-primary: var(--uc-d-primary);
    --md-sys-color-on-primary: var(--uc-d-on-primary);
    --md-sys-color-primary-container: var(--uc-d-primary-container);
    --md-sys-color-on-primary-container: var(--uc-d-on-primary-container);
    --md-sys-color-secondary: var(--uc-d-secondary);
    --md-sys-color-on-secondary: var(--uc-d-on-secondary);
    --md-sys-color-secondary-container: var(--uc-d-secondary-container);
    --md-sys-color-on-secondary-container: var(--uc-d-on-secondary-container);
    --md-sys-color-tertiary: var(--uc-d-tertiary);
    --md-sys-color-on-tertiary: var(--uc-d-on-tertiary);
    --md-sys-color-tertiary-container: var(--uc-d-tertiary-container);
    --md-sys-color-on-tertiary-container: var(--uc-d-on-tertiary-container);
    --md-sys-color-error: var(--uc-d-error);
    --md-sys-color-on-error: var(--uc-d-on-error);
    --md-sys-color-error-container: var(--uc-d-error-container);
    --md-sys-color-on-error-container: var(--uc-d-on-error-container);
    --md-sys-color-success: var(--uc-d-success);
    --md-sys-color-on-success: var(--uc-d-on-success);
    --md-sys-color-success-container: var(--uc-d-success-container);
    --md-sys-color-on-success-container: var(--uc-d-on-success-container);
    --md-sys-color-warning: var(--uc-d-warning);
    --md-sys-color-on-warning: var(--uc-d-on-warning);
    --md-sys-color-warning-container: var(--uc-d-warning-container);
    --md-sys-color-on-warning-container: var(--uc-d-on-warning-container);
    --md-sys-color-exam: var(--uc-d-exam);
    --md-sys-color-exam-container: var(--uc-d-exam-container);
    --md-sys-color-on-exam-container: var(--uc-d-on-exam-container);
    --md-sys-color-surface: var(--uc-d-surface);
    --md-sys-color-surface-dim: var(--uc-d-surface-dim);
    --md-sys-color-surface-bright: var(--uc-d-surface-bright);
    --md-sys-color-surface-container-lowest: var(--uc-d-surface-container-lowest);
    --md-sys-color-surface-container-low: var(--uc-d-surface-container-low);
    --md-sys-color-surface-container: var(--uc-d-surface-container);
    --md-sys-color-surface-container-high: var(--uc-d-surface-container-high);
    --md-sys-color-surface-container-highest: var(--uc-d-surface-container-highest);
    --md-sys-color-on-surface: var(--uc-d-on-surface);
    --md-sys-color-on-surface-variant: var(--uc-d-on-surface-variant);
    --md-sys-color-outline: var(--uc-d-outline);
    --md-sys-color-outline-variant: var(--uc-d-outline-variant);
    --md-sys-color-inverse-surface: var(--uc-d-inverse-surface);
    --md-sys-color-inverse-on-surface: var(--uc-d-inverse-on-surface);
    --md-sys-color-inverse-primary: var(--uc-d-inverse-primary);
    --md-sys-color-scrim: var(--uc-d-scrim);
    --uc-shadow-sm: var(--uc-d-shadow-sm);
    --uc-shadow-md: var(--uc-d-shadow-md);
    --uc-shadow-lg: var(--uc-d-shadow-lg);
  }
}

@supports (color: light-dark(white, black)) {
  .uc-workbench,
  .uc-card-root {
    --md-sys-color-primary: light-dark(var(--uc-l-primary), var(--uc-d-primary));
    --md-sys-color-on-primary: light-dark(var(--uc-l-on-primary), var(--uc-d-on-primary));
    --md-sys-color-primary-container: light-dark(var(--uc-l-primary-container), var(--uc-d-primary-container));
    --md-sys-color-on-primary-container: light-dark(var(--uc-l-on-primary-container), var(--uc-d-on-primary-container));
    --md-sys-color-secondary: light-dark(var(--uc-l-secondary), var(--uc-d-secondary));
    --md-sys-color-on-secondary: light-dark(var(--uc-l-on-secondary), var(--uc-d-on-secondary));
    --md-sys-color-secondary-container: light-dark(var(--uc-l-secondary-container), var(--uc-d-secondary-container));
    --md-sys-color-on-secondary-container: light-dark(var(--uc-l-on-secondary-container), var(--uc-d-on-secondary-container));
    --md-sys-color-tertiary: light-dark(var(--uc-l-tertiary), var(--uc-d-tertiary));
    --md-sys-color-on-tertiary: light-dark(var(--uc-l-on-tertiary), var(--uc-d-on-tertiary));
    --md-sys-color-tertiary-container: light-dark(var(--uc-l-tertiary-container), var(--uc-d-tertiary-container));
    --md-sys-color-on-tertiary-container: light-dark(var(--uc-l-on-tertiary-container), var(--uc-d-on-tertiary-container));
    --md-sys-color-error: light-dark(var(--uc-l-error), var(--uc-d-error));
    --md-sys-color-on-error: light-dark(var(--uc-l-on-error), var(--uc-d-on-error));
    --md-sys-color-error-container: light-dark(var(--uc-l-error-container), var(--uc-d-error-container));
    --md-sys-color-on-error-container: light-dark(var(--uc-l-on-error-container), var(--uc-d-on-error-container));
    --md-sys-color-success: light-dark(var(--uc-l-success), var(--uc-d-success));
    --md-sys-color-on-success: light-dark(var(--uc-l-on-success), var(--uc-d-on-success));
    --md-sys-color-success-container: light-dark(var(--uc-l-success-container), var(--uc-d-success-container));
    --md-sys-color-on-success-container: light-dark(var(--uc-l-on-success-container), var(--uc-d-on-success-container));
    --md-sys-color-warning: light-dark(var(--uc-l-warning), var(--uc-d-warning));
    --md-sys-color-on-warning: light-dark(var(--uc-l-on-warning), var(--uc-d-on-warning));
    --md-sys-color-warning-container: light-dark(var(--uc-l-warning-container), var(--uc-d-warning-container));
    --md-sys-color-on-warning-container: light-dark(var(--uc-l-on-warning-container), var(--uc-d-on-warning-container));
    --md-sys-color-exam: light-dark(var(--uc-l-exam), var(--uc-d-exam));
    --md-sys-color-exam-container: light-dark(var(--uc-l-exam-container), var(--uc-d-exam-container));
    --md-sys-color-on-exam-container: light-dark(var(--uc-l-on-exam-container), var(--uc-d-on-exam-container));
    --md-sys-color-surface: light-dark(var(--uc-l-surface), var(--uc-d-surface));
    --md-sys-color-surface-dim: light-dark(var(--uc-l-surface-dim), var(--uc-d-surface-dim));
    --md-sys-color-surface-bright: light-dark(var(--uc-l-surface-bright), var(--uc-d-surface-bright));
    --md-sys-color-surface-container-lowest: light-dark(var(--uc-l-surface-container-lowest), var(--uc-d-surface-container-lowest));
    --md-sys-color-surface-container-low: light-dark(var(--uc-l-surface-container-low), var(--uc-d-surface-container-low));
    --md-sys-color-surface-container: light-dark(var(--uc-l-surface-container), var(--uc-d-surface-container));
    --md-sys-color-surface-container-high: light-dark(var(--uc-l-surface-container-high), var(--uc-d-surface-container-high));
    --md-sys-color-surface-container-highest: light-dark(var(--uc-l-surface-container-highest), var(--uc-d-surface-container-highest));
    --md-sys-color-on-surface: light-dark(var(--uc-l-on-surface), var(--uc-d-on-surface));
    --md-sys-color-on-surface-variant: light-dark(var(--uc-l-on-surface-variant), var(--uc-d-on-surface-variant));
    --md-sys-color-outline: light-dark(var(--uc-l-outline), var(--uc-d-outline));
    --md-sys-color-outline-variant: light-dark(var(--uc-l-outline-variant), var(--uc-d-outline-variant));
    --md-sys-color-inverse-surface: light-dark(var(--uc-l-inverse-surface), var(--uc-d-inverse-surface));
    --md-sys-color-inverse-on-surface: light-dark(var(--uc-l-inverse-on-surface), var(--uc-d-inverse-on-surface));
    --md-sys-color-inverse-primary: light-dark(var(--uc-l-inverse-primary), var(--uc-d-inverse-primary));
    --md-sys-color-scrim: light-dark(var(--uc-l-scrim), var(--uc-d-scrim));
    --uc-shadow-sm: light-dark(var(--uc-l-shadow-sm), var(--uc-d-shadow-sm));
    --uc-shadow-md: light-dark(var(--uc-l-shadow-md), var(--uc-d-shadow-md));
    --uc-shadow-lg: light-dark(var(--uc-l-shadow-lg), var(--uc-d-shadow-lg));
  }
}

/* Explicit preferences override the OS scheme on campus surfaces only. */

.uc-workbench[data-uc-theme="dark"],
.uc-card-root[data-uc-theme="dark"] {
  color-scheme: dark;
}

.uc-workbench[data-uc-theme="light"],
.uc-card-root[data-uc-theme="light"] {
  color-scheme: light;
}

.uc-workbench,
.uc-card-root {
  --uc-theme-page: var(--md-sys-color-surface);
  --uc-theme-panel: var(--md-sys-color-surface-container-low);
  --uc-theme-raised: var(--md-sys-color-surface-container-high);
  --uc-theme-action: var(--md-sys-color-primary);
  --uc-theme-on-action: var(--md-sys-color-on-primary);
  --uc-theme-action-tonal: var(--md-sys-color-secondary-container);
  --uc-theme-on-action-tonal: var(--md-sys-color-on-secondary-container);
}

${Object.entries(themePalettes).map(([id, p]) => `
:is(.uc-workbench, .uc-card-root)[data-uc-palette="${id}"] {
  --uc-l-primary: ${p.action};
  --uc-d-primary: ${p.darkAction};
  --uc-l-on-primary: ${p.onAction};
  --uc-d-on-primary: ${p.darkOnAction};
  --uc-l-primary-container: ${p.container};
  --uc-d-primary-container: ${p.darkContainer};
  --uc-l-on-primary-container: ${p.onContainer};
  --uc-d-on-primary-container: ${p.darkOnContainer};
  --uc-l-secondary-container: ${p.secContainer};
  --uc-d-secondary-container: ${p.darkSecContainer};
  --uc-l-on-secondary-container: ${p.onSecContainer};
  --uc-d-on-secondary-container: ${p.darkOnSecContainer};
  --uc-l-inverse-primary: ${p.darkAction};
  --uc-d-inverse-primary: ${p.action};
  --md-sys-color-primary: ${p.action};
  --md-sys-color-on-primary: ${p.onAction};
  --md-sys-color-primary-container: ${p.container};
  --md-sys-color-on-primary-container: ${p.onContainer};
  --md-sys-color-secondary-container: ${p.secContainer};
  --md-sys-color-on-secondary-container: ${p.onSecContainer};
  --md-sys-color-primary: light-dark(${p.action}, ${p.darkAction});
  --md-sys-color-on-primary: light-dark(${p.onAction}, ${p.darkOnAction});
  --md-sys-color-primary-container: light-dark(${p.container}, ${p.darkContainer});
  --md-sys-color-on-primary-container: light-dark(${p.onContainer}, ${p.darkOnContainer});
  --md-sys-color-secondary-container: light-dark(${p.secContainer}, ${p.darkSecContainer});
  --md-sys-color-on-secondary-container: light-dark(${p.onSecContainer}, ${p.darkOnSecContainer});
  --uc-theme-page: light-dark(${p.page}, ${p.darkPage});
  --uc-theme-panel: light-dark(${p.panel}, ${p.darkPanel});
  --uc-theme-raised: light-dark(${p.raised}, ${p.darkRaised});
  --uc-theme-action: light-dark(${p.action}, ${p.darkAction});
  --uc-theme-on-action: light-dark(${p.onAction}, ${p.darkOnAction});
  --uc-theme-action-tonal: light-dark(${p.secContainer}, ${p.darkSecContainer});
  --uc-theme-on-action-tonal: light-dark(${p.onSecContainer}, ${p.darkOnSecContainer});
}
.uc-appearance-swatch[data-swatch="${id}"] {
  --uc-swatch-fill: light-dark(${p.container}, ${p.darkAction});
  --uc-swatch-ink: light-dark(${p.onContainer}, ${p.darkOnAction});
  --uc-swatch-ring: light-dark(${p.action}, ${p.darkPage});
}`).join('\n')}

/* ==========================================================================
   Reset & Utilities
   ========================================================================== */

.uc-workbench *,
.uc-workbench *::before,
.uc-workbench *::after,
.uc-card-root *,
.uc-card-root *::before,
.uc-card-root *::after {
  box-sizing: border-box;
}

.uc-workbench {
  position: relative;
  height: 100%;
  width: 100%;
  display: flex;
  flex-direction: row;
  overflow: hidden;
  background: var(--uc-theme-page);
  color: var(--md-sys-color-on-surface);
  scrollbar-color: var(--md-sys-color-outline-variant) transparent;
}

.uc-workbench :focus-visible,
.uc-card-root :focus-visible {
  outline: 2px solid var(--uc-theme-action);
  outline-offset: 2px;
}

.uc-a11y-only {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  clip-path: inset(50%);
  overflow: hidden;
  white-space: nowrap;
}

.uc-tabular {
  font-variant-numeric: tabular-nums;
}

.uc-muted {
  color: var(--md-sys-color-on-surface-variant);
}

.uc-link {
  color: var(--md-sys-color-primary);
  text-decoration: none;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: var(--md-sys-shape-corner-extra-small);
}

.uc-link:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

/* ==========================================================================
   Adaptive App Shell (MD3 Navigation Rail -> Bottom Bar)
   ========================================================================== */

.uc-nav-rail {
  width: 80px;
  flex: none;
  background: var(--uc-theme-panel);
  border-inline-end: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 16px 8px;
  gap: 8px;
  overflow-y: auto;
  z-index: 4;
}

.uc-brand-mark {
  width: 44px;
  height: 44px;
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: grid;
  place-items: center;
  margin-bottom: 12px;
  flex: none;
}

.uc-nav-items {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  width: 100%;
}

.uc-nav-item {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 0;
  width: 64px;
  font: inherit;
  font-size: var(--md-sys-typescale-label-medium-size);
  line-height: var(--md-sys-typescale-label-medium-lh);
  font-weight: 500;
  transition: color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
  position: relative;
  border-radius: var(--md-sys-shape-corner-medium);
  touch-action: pan-x;
  -webkit-user-select: none;
  user-select: none;
}

.uc-nav-item[data-dragging] .uc-nav-indicator {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
  opacity: 0.65;
  cursor: grabbing;
}

.uc-nav-item[data-drop]::after {
  content: '';
  position: absolute;
  inset-inline: 6px;
  block-size: 2px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary);
  pointer-events: none;
}

.uc-nav-item[data-drop="before"]::after { inset-block-start: -6px; }
.uc-nav-item[data-drop="after"]::after { inset-block-end: -6px; }

@media (forced-colors: active) {
  .uc-nav-item[data-drop]::after { background: Highlight; forced-color-adjust: none; }
}

.uc-nav-indicator {
  width: 56px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-full);
  display: grid;
  place-items: center;
  transition:
    background-color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard),
    transform var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-nav-item:hover .uc-nav-indicator {
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
}

.uc-nav-item[aria-current="page"] {
  color: var(--md-sys-color-on-surface);
  font-weight: 600;
}

.uc-nav-item[aria-current="page"] .uc-nav-indicator {
  background: var(--uc-theme-action-tonal);
  color: var(--uc-theme-action);
}

.uc-main-column {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.uc-top-bar {
  flex: none;
  min-height: 64px;
  padding: 10px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  background: var(--uc-theme-page);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  z-index: 3;
}

.uc-top-bar-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.uc-top-bar-title h1 {
  margin: 0;
  font-family: var(--md-ref-typeface-brand);
  font-size: var(--md-sys-typescale-title-large-size);
  line-height: var(--md-sys-typescale-title-large-lh);
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
}

.uc-top-bar-sub {
  font-size: var(--md-sys-typescale-body-small-size);
  color: var(--md-sys-color-on-surface-variant);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.uc-top-bar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.uc-appearance {
  position: fixed;
  margin: 0;
  --uc-appearance-width: 304px;
  inset: var(--uc-appearance-y, 64px) auto auto clamp(4px, calc(var(--uc-appearance-x, 330px) - var(--uc-appearance-width)), calc(100vw - var(--uc-appearance-width) - 4px));
  width: min(var(--uc-appearance-width), calc(100vw - 8px));
  padding: 12px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--uc-theme-raised);
  color: var(--md-sys-color-on-surface);
  box-shadow: var(--uc-shadow-md);
}

.uc-appearance .uc-segmented {
  display: flex;
  width: 100%;
}

.uc-appearance .uc-segmented-btn {
  flex: 1 1 auto;
  padding-inline: 6px;
  white-space: nowrap;
}

.uc-appearance .uc-segmented-btn:focus-visible {
  outline-offset: -3px;
}

.uc-appearance-swatches {
  margin-top: 12px;
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  gap: clamp(3px, 1.6vw, 7px);
}

.uc-appearance-swatch {
  display: grid;
  place-items: center;
  inline-size: 100%;
  block-size: 32px;
  padding: 0;
  border: 1.5px solid var(--uc-swatch-ring, var(--md-sys-color-outline));
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--uc-swatch-fill);
  color: var(--uc-swatch-ink, var(--md-sys-color-on-surface));
  cursor: pointer;
}

.uc-appearance-swatch[aria-pressed="true"] {
  box-shadow: inset 0 0 0 2px var(--uc-swatch-ring, var(--md-sys-color-primary));
}

.uc-info-trigger-wrap {
  position: relative;
  display: inline-flex;
}

.uc-icon-badge-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 8px;
  height: 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-error);
  border: 1.5px solid var(--uc-theme-page);
  pointer-events: none;
}

.uc-update-channel {
  display: inline-grid;
  grid-template-columns: repeat(2, 1fr);
  padding: 2px;
  border-radius: var(--md-sys-shape-corner-small);
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 7%, transparent);
}
.uc-update-channel label {
  position: relative;
  display: grid;
}
.uc-update-channel input {
  position: absolute;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.uc-update-channel span {
  display: grid;
  place-items: center;
  min-block-size: 30px;
  padding-inline: 16px;
  border: 1px solid transparent;
  border-radius: calc(var(--md-sys-shape-corner-small) - 2px);
  color: var(--md-sys-color-on-surface-variant);
}
.uc-update-channel input:is(:hover, :checked) + span {
  color: var(--md-sys-color-on-surface);
}
.uc-update-channel input:checked + span {
  background: light-dark(var(--md-sys-color-surface-container-lowest), var(--md-sys-color-surface-container-highest));
  border-color: color-mix(in srgb, currentColor 12%, transparent);
  box-shadow: var(--uc-shadow-sm);
  font-weight: 600;
}
.uc-update-channel input:focus-visible + span {
  outline: 2px solid var(--uc-theme-action);
  outline-offset: -2px;
}
.uc-update-channel input:is(:disabled, [aria-disabled="true"]) {
  cursor: not-allowed;
}
@media (forced-colors: active) {
  .uc-update-channel input:checked + span { border-color: Highlight; }
}

.uc-info-drawer {
  position: fixed;
  margin: 0;
  --uc-info-width: 340px;
  inset: var(--uc-info-y, 64px) auto auto clamp(4px, calc(var(--uc-info-x, 360px) - var(--uc-info-width)), calc(100vw - var(--uc-info-width) - 4px));
  width: min(var(--uc-info-width), calc(100vw - 12px));
  max-height: min(76vh, 520px);
  overflow-y: auto;
  padding: 14px 16px;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--uc-theme-raised);
  color: var(--md-sys-color-on-surface);
  box-shadow: var(--uc-shadow-md);
  display: none;
  flex-direction: column;
  gap: 12px;
}

.uc-info-drawer:is(:popover-open, .\\:popover-open),
.uc-info-drawer[data-open="true"] {
  display: flex;
}

@media (forced-colors: active) {
  .uc-appearance-swatch {
    forced-color-adjust: none;
    border-color: ButtonText;
  }

  .uc-appearance-swatch:focus-visible {
    outline-color: Highlight;
  }
}

.uc-scroll-area {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 20px 24px 32px;
}

.uc-page-container {
  max-width: 1280px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.uc-page-container--narrow {
  max-width: 960px;
}

@media (max-width: 767px) {
  .uc-workbench {
    flex-direction: column;
  }

  .uc-nav-rail {
    order: 2;
    width: 100%;
    height: 68px;
    flex-direction: row;
    justify-content: space-around;
    padding: 6px 12px;
    border-inline-end: 0;
    border-top: 1px solid var(--md-sys-color-outline-variant);
    background: var(--uc-theme-panel);
  }

  .uc-brand-mark {
    display: none;
  }

  .uc-nav-items {
    flex-direction: row;
    justify-content: space-around;
    gap: 4px;
  }

  .uc-nav-item {
    flex: 1 1 0;
    min-width: 0;
    touch-action: pan-y;
  }

  .uc-nav-item[data-drop]::after {
    inset-block: 3px;
    inset-inline: auto;
    block-size: auto;
    inline-size: 2px;
  }

  .uc-nav-item[data-drop="before"]::after { inset-inline-start: -4px; }
  .uc-nav-item[data-drop="after"]::after { inset-inline-end: -4px; }

  .uc-top-bar {
    padding: 8px 14px;
  }

  .uc-top-bar-sub {
    display: none;
  }

  .uc-scroll-area {
    padding: 14px 12px 24px;
  }
}

/* ==========================================================================
   MD3 Primitives (Buttons, Chips, Segmented, Inputs, Cards, Banners)
   ========================================================================== */

.uc-btn {
  appearance: none;
  border: 1px solid transparent;
  border-radius: var(--md-sys-shape-corner-full);
  height: 36px;
  padding: 0 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font: inherit;
  font-size: var(--md-sys-typescale-label-large-size);
  line-height: 1;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex: none;
  transition:
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    border-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    box-shadow var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    transform var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard);
}

.uc-btn--sm {
  height: 30px;
  padding: 0 12px;
  font-size: var(--md-sys-typescale-label-medium-size);
}

.uc-btn:active:not(:disabled) {
  transform: scale(0.98);
}

.uc-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.uc-btn--filled {
  background: var(--uc-theme-action);
  color: var(--uc-theme-on-action);
}

.uc-btn--filled:hover:not(:disabled) {
  box-shadow: var(--uc-shadow-sm);
  filter: brightness(1.06);
}

.uc-btn--tonal {
  background: var(--uc-theme-action-tonal);
  color: var(--uc-theme-on-action-tonal);
}

.uc-btn--tonal:hover:not(:disabled) {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.uc-btn--outlined {
  background: transparent;
  border-color: var(--md-sys-color-outline);
  color: var(--uc-theme-action);
}

.uc-btn--outlined:hover:not(:disabled) {
  background: var(--uc-theme-panel);
}

.uc-btn--text {
  background: transparent;
  color: var(--uc-theme-action);
  padding: 0 12px;
}

.uc-btn--text:hover:not(:disabled) {
  background: var(--uc-theme-panel);
}

.uc-btn--danger {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}

.uc-icon-btn {
  appearance: none;
  border: 0;
  width: 36px;
  height: 36px;
  border-radius: var(--md-sys-shape-corner-full);
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  background: transparent;
  color: var(--uc-theme-action);
  flex: none;
  transition:
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-icon-btn:hover:not(:disabled) {
  background: var(--uc-theme-action-tonal);
  color: var(--uc-theme-action);
}

.uc-icon-btn--tonal {
  background: var(--uc-theme-action-tonal);
  color: var(--uc-theme-on-action-tonal);
}

.uc-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Segmented Button */
.uc-segmented {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-corner-full);
  overflow: hidden;
  background: var(--md-sys-color-surface-container-lowest);
  flex: none;
}

.uc-segmented-btn {
  appearance: none;
  border: 0;
  border-inline-start: 1px solid var(--md-sys-color-outline-variant);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  height: 36px;
  padding: 0 14px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font: inherit;
  font-size: var(--md-sys-typescale-label-large-size);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-segmented-btn:first-child {
  border-inline-start: 0;
}

.uc-segmented-btn:hover:not([aria-pressed="true"]) {
  background: var(--uc-theme-panel);
}

.uc-segmented-btn:focus-visible {
  outline-offset: -3px;
}

.uc-segmented-btn[aria-pressed="true"] {
  background: var(--uc-theme-action-tonal);
  color: var(--uc-theme-on-action-tonal);
  font-weight: 600;
}

/* Chips */
.uc-chip-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.uc-chip {
  appearance: none;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-small);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  min-height: 30px;
  padding: 4px 12px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font: inherit;
  font-size: var(--md-sys-typescale-label-medium-size);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    border-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-chip:hover {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent);
  color: var(--md-sys-color-on-surface);
}

.uc-chip[aria-pressed="true"],
.uc-chip--selected {
  background: var(--uc-theme-action-tonal);
  border-color: transparent;
  color: var(--uc-theme-on-action-tonal);
  font-weight: 600;
}

.uc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: var(--md-sys-shape-corner-full);
  font-size: var(--md-sys-typescale-label-small-size);
  line-height: 1.35;
  font-weight: 600;
  white-space: nowrap;
}

.uc-badge--primary {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.uc-badge--secondary {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.uc-badge--tertiary {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
}

.uc-badge--success {
  background: var(--md-sys-color-success-container);
  color: var(--md-sys-color-on-success-container);
}

.uc-badge--warning {
  background: var(--md-sys-color-warning-container);
  color: var(--md-sys-color-on-warning-container);
}

.uc-badge--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.uc-badge--neutral {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface-variant);
}

/* Cards */
.uc-surface-card {
  background: var(--uc-theme-panel);
  border-radius: var(--md-sys-shape-corner-large);
  padding: 16px 20px;
}

.uc-surface-card--outlined {
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
}

/* Form Controls */
.uc-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.uc-field-label {
  font-size: var(--md-sys-typescale-label-medium-size);
  font-weight: 500;
  color: var(--md-sys-color-on-surface-variant);
}

.uc-input,
.uc-select,
.uc-textarea {
  font: inherit;
  color: var(--md-sys-color-on-surface);
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline);
  border-radius: var(--md-sys-shape-corner-small);
  padding: 8px 12px;
  min-width: 0;
  width: 100%;
  transition:
    border-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-input,
.uc-select {
  height: 38px;
}

.uc-textarea {
  min-height: 76px;
  resize: vertical;
}

.uc-input:focus,
.uc-select:focus,
.uc-textarea:focus {
  border-color: var(--md-sys-color-primary);
  outline: 1px solid var(--md-sys-color-primary);
}

/* Search Bar */
.uc-search-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 14px;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  border: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface);
  min-width: 200px;
  flex: 1;
}

.uc-search-bar:focus-within {
  border-color: transparent;
  outline: 2px solid var(--md-sys-color-primary);
}

.uc-search-bar input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  outline: none;
}

.uc-search-bar input::-webkit-search-cancel-button,
input[type="search"]::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
  display: none;
}

.uc-search-bar input::placeholder {
  color: var(--md-sys-color-on-surface-variant);
}

/* Status Banner */
.uc-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--md-sys-shape-corner-medium);
  font-size: var(--md-sys-typescale-body-small-size);
  line-height: 1.45;
}

.uc-banner--info {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.uc-banner--warning {
  background: var(--md-sys-color-warning-container);
  color: var(--md-sys-color-on-warning-container);
}

.uc-banner--error {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
}

.uc-banner--success {
  background: var(--md-sys-color-success-container);
  color: var(--md-sys-color-on-success-container);
}

.uc-banner-body {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

/* ==========================================================================
   Account Status Pill
   ========================================================================== */

.uc-account-pill {
  appearance: none;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-full);
  height: 36px;
  padding: 0 12px 0 8px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface);
  font: inherit;
  font-size: var(--md-sys-typescale-label-large-size);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-account-pill:hover {
  background: var(--md-sys-color-surface-container-high);
}

.uc-account-pill--connected {
  background: var(--md-sys-color-success-container);
  color: var(--md-sys-color-on-success-container);
  border-color: transparent;
}

.uc-account-pill--mfa {
  background: var(--md-sys-color-warning-container);
  color: var(--md-sys-color-on-warning-container);
  border-color: transparent;
}

.uc-account-pill--expired {
  background: var(--md-sys-color-error-container);
  color: var(--md-sys-color-on-error-container);
  border-color: transparent;
}

.uc-account-pill--pending {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  border-color: transparent;
}

.uc-status-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: currentColor;
  flex: none;
}

@media (prefers-reduced-motion: no-preference) {
  .uc-status-dot--pulse {
    animation: uc-pulse 1.5s var(--md-sys-motion-easing-standard) infinite;
  }
}

@keyframes uc-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}

/* ==========================================================================
   Native Dialog (Modern Top-Layer + Scroll Containment)
   ========================================================================== */

dialog.uc-dialog {
  margin: auto;
  padding: 0;
  border: 0;
  border-radius: var(--md-sys-shape-corner-extra-large);
  background: var(--uc-theme-raised);
  color: var(--md-sys-color-on-surface);
  box-shadow: var(--uc-shadow-lg);
  width: min(520px, calc(100vw - 32px));
  max-height: min(86vh, 840px);
  overflow: hidden;
  opacity: 0;
  transition-property: opacity, transform, display, overlay;
  transition-duration: var(--md-sys-motion-duration-short4);
  transition-timing-function: var(--md-sys-motion-easing-emphasized-accelerate);
  transition-behavior: allow-discrete;
}

dialog.uc-dialog--lg {
  width: min(720px, calc(100vw - 32px));
}

dialog.uc-dialog--sm {
  width: min(420px, calc(100vw - 32px));
}

@media (prefers-reduced-motion: no-preference) {
  dialog.uc-dialog {
    transform: translateY(8px) scale(0.96);
  }
}

dialog.uc-dialog[open] {
  display: flex;
  flex-direction: column;
  opacity: 1;
  transition-duration: var(--md-sys-motion-duration-medium2);
  transition-timing-function: var(--md-sys-motion-easing-emphasized-decelerate);

  @starting-style {
    opacity: 0;
  }

  @media (prefers-reduced-motion: no-preference) {
    transform: translateY(0) scale(1);

    @starting-style {
      transform: translateY(8px) scale(0.96);
    }
  }
}

dialog.uc-dialog:modal {
  overscroll-behavior: contain;
}

dialog.uc-dialog::backdrop {
  background: transparent;
  overflow: hidden;
  overscroll-behavior: contain;
  transition-property: background-color, display, overlay;
  transition-duration: var(--md-sys-motion-duration-short4);
  transition-behavior: allow-discrete;
}

dialog.uc-dialog[open]::backdrop {
  background: var(--md-sys-color-scrim);

  @starting-style {
    background: transparent;
  }
}

dialog.uc-dialog[data-stacked="true"]::backdrop,
dialog.uc-dialog[open][data-stacked="true"]::backdrop {
  background: transparent;
}

@media (prefers-reduced-motion: reduce) {
  dialog.uc-dialog,
  dialog.uc-dialog::backdrop {
    transition-duration: 90ms;
  }
}

.uc-dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 24px 12px;
  flex: none;
}

.uc-dialog-title {
  margin: 0;
  font-family: var(--md-ref-typeface-brand);
  font-size: var(--md-sys-typescale-title-large-size);
  line-height: var(--md-sys-typescale-title-large-lh);
  font-weight: 600;
}

.uc-dialog-body {
  padding: 4px 24px 20px;
  overflow-y: auto;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.uc-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  padding: 12px 24px 20px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  flex: none;
}

.uc-account-section,
.uc-account-fields {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.uc-account-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.uc-account-row--spread {
  justify-content: space-between;
}

.uc-account-management {
  padding-top: 12px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.uc-account-management .uc-account-danger {
  color: var(--md-sys-color-error);
}

@media (pointer: coarse) {
  .uc-account-row > .uc-btn {
    min-block-size: 48px;
  }
}

/* ==========================================================================
   Menu & Snackbar
   ========================================================================== */

.uc-menu-anchor {
  position: relative;
  display: inline-flex;
}

.uc-menu-surface {
  position: absolute;
  top: calc(100% + 6px);
  inset-inline-end: 0;
  z-index: 20;
  min-width: 210px;
  max-width: 280px;
  padding: 6px;
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--md-sys-color-surface-container-high);
  box-shadow: var(--uc-shadow-md);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.uc-menu-surface--start {
  inset-inline-end: auto;
  inset-inline-start: 0;
}

.uc-menu-surface--top {
  top: auto;
  bottom: calc(100% + 6px);
}

.uc-menu-item {
  appearance: none;
  border: 0;
  border-radius: var(--md-sys-shape-corner-small);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  padding: 9px 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  text-align: start;
  font: inherit;
  font-size: var(--md-sys-typescale-body-medium-size);
  cursor: pointer;
  text-decoration: none;
}

.uc-menu-item:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-highest);
}

.uc-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.uc-menu-divider {
  height: 1px;
  margin: 4px 6px;
  background: var(--md-sys-color-outline-variant);
}

.uc-snackbar-host {
  position: fixed;
  inset-block-end: 20px;
  inset-inline-start: 50%;
  transform: translateX(-50%);
  z-index: 50;
  pointer-events: none;
  max-width: min(460px, calc(100vw - 32px));
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
}

.uc-snackbar-host[popover]:not(:popover-open):not(.\\:popover-open):not([data-open="true"]) {
  display: none;
}

.uc-snackbar-host[popover]:is(:popover-open, .\\:popover-open),
.uc-snackbar-host[data-open="true"] {
  display: block;
}

.uc-snackbar {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px 10px 16px;
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  box-shadow: var(--uc-shadow-md);
  font-size: var(--md-sys-typescale-body-medium-size);
}

.uc-snackbar-action {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--md-sys-color-inverse-primary);
  font: inherit;
  font-weight: 600;
  padding: 4px 8px;
  border-radius: var(--md-sys-shape-corner-extra-small);
  cursor: pointer;
  white-space: nowrap;
}

/* ==========================================================================
   View 1: Agenda Supporting-Pane & Weekly Timeline
   ========================================================================== */

.uc-agenda-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 12px;
  min-width: 0;
}

.uc-agenda-toolbar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

.uc-week-range-label {
  font-family: var(--md-ref-typeface-brand);
  font-size: var(--md-sys-typescale-title-medium-size);
  font-weight: 600;
  padding: 0 6px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.uc-agenda-panes {
  display: grid;
  --uc-agenda-height: min(680px, 72vh);
  grid-template-columns: minmax(0, 1fr) 328px;
  gap: 16px;
  align-items: start;
}

@media (max-width: 1079px) {
  .uc-agenda-panes {
    grid-template-columns: minmax(0, 1fr);
  }
}

.uc-mobile-pane-switch {
  display: none;
}

@media (max-width: 1079px) {
  .uc-mobile-pane-switch {
    display: flex;
    justify-content: flex-start;
  }

  .uc-pane--hidden-narrow {
    display: none;
  }
}

/* Calendar Grid */
.uc-calendar-shell {
  background: var(--md-sys-color-surface-container-lowest);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-large);
  overflow: auto;
  block-size: var(--uc-agenda-height);
  overflow-anchor: none;
  scroll-padding-block-start: var(--uc-week-head-height, 0px);
  scrollbar-color: var(--md-sys-color-outline-variant) transparent;
}

.uc-week-grid {
  min-width: 680px;
}

.uc-week-sticky {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--uc-theme-panel);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.uc-week-row {
  display: grid;
  grid-template-columns: 52px repeat(7, minmax(88px, 1fr));
}

.uc-week-corner {
  padding: 4px;
  font-size: var(--md-sys-typescale-label-small-size);
  color: var(--md-sys-color-on-surface-variant);
  text-align: center;
  display: flex;
  align-items: center;
  justify-content: center;
}

.uc-week-day-head {
  padding: 4px;
  text-align: center;
  border-inline-start: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 6px;
}

.uc-week-day-name {
  font-size: var(--md-sys-typescale-label-small-size);
  color: var(--md-sys-color-on-surface-variant);
  font-weight: 500;
}

.uc-week-day-num {
  width: 23px;
  height: 23px;
  border-radius: var(--md-sys-shape-corner-full);
  display: grid;
  place-items: center;
  font-size: var(--md-sys-typescale-title-small-size);
  font-weight: 600;
}

.uc-week-day-head[data-today="true"] .uc-week-day-name {
  color: var(--md-sys-color-primary);
  font-weight: 600;
}

.uc-week-day-head[data-today="true"] .uc-week-day-num {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.uc-allday-row {
  border-top: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
}

.uc-allday-cell {
  padding: 4px;
  border-inline-start: 1px solid var(--md-sys-color-outline-variant);
  min-height: 22px;
  max-block-size: min(112px, 20vh);
  overflow: auto;
  overscroll-behavior-y: contain;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.uc-ruler {
  position: relative;
  background: var(--md-sys-color-surface-container-lowest);
}

.uc-ruler-tick {
  position: absolute;
  inset-inline-end: 6px;
  transform: translateY(-50%);
  font-size: var(--md-sys-typescale-label-small-size);
  color: var(--md-sys-color-on-surface-variant);
  user-select: none;
}

.uc-ruler-tick[data-edge="start"] {
  transform: none;
}

.uc-ruler-tick[data-edge="end"] {
  transform: translateY(-100%);
}

.uc-track {
  position: relative;
  border-inline-start: 1px solid var(--md-sys-color-outline-variant);
  background-image: repeating-linear-gradient(
    to bottom,
    var(--md-sys-color-outline-variant) 0 1px,
    transparent 1px var(--uc-hour-size)
  );
  background-position: 0 var(--uc-hour-offset);
  cursor: crosshair;
}

.uc-track[data-today="true"] {
  background-color: var(--uc-theme-page);
}

.uc-now-line {
  position: absolute;
  inset-inline: 0;
  height: 2px;
  background: var(--md-sys-color-error);
  z-index: 2;
  pointer-events: none;
}

.uc-now-line::before {
  content: '';
  position: absolute;
  inset-inline-start: -4px;
  top: -3px;
  width: 8px;
  height: 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-error);
}

/* Event Blocks (Tonal Semantic Colors) */
.uc-event-block {
  appearance: none;
  border: 0;
  border-inline-start: 3px solid var(--md-sys-color-primary);
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  padding: 0 6px;
  text-align: start;
  font: inherit;
  font-size: var(--md-sys-typescale-label-medium-size);
  line-height: 1.25;
  overflow: hidden;
  cursor: pointer;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 1px;
  transition: filter var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard);
}

.uc-track .uc-event-block {
  position: absolute;
  z-index: 1;
}

.uc-event-block > :first-child {
  margin-block-start: 3px;
}

.uc-event-block:hover {
  filter: brightness(0.96);
  z-index: 2;
}

.uc-event-block[data-kind="exam"] {
  background: var(--md-sys-color-exam-container);
  color: var(--md-sys-color-on-exam-container);
  border-inline-start-color: var(--md-sys-color-exam);
}

.uc-event-block[data-kind="event"] {
  background: var(--md-sys-color-tertiary-container);
  color: var(--md-sys-color-on-tertiary-container);
  border-inline-start-color: var(--md-sys-color-tertiary);
}

.uc-event-block[data-kind="reservation"],
.uc-event-block[data-kind="task"] {
  background: var(--md-sys-color-success-container);
  color: var(--md-sys-color-on-success-container);
  border-inline-start-color: var(--md-sys-color-success);
}

.uc-event-block[data-kind="note"] {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  border-inline-start-color: var(--md-sys-color-secondary);
}

.uc-event-block[data-done="true"] {
  opacity: 0.65;
  text-decoration: line-through;
}

.uc-event-block[data-deadline] {
  border-inline-start: 0;
  background: transparent;
  color: var(--md-sys-color-on-error-container);
  justify-content: center;
  padding: 0;
}

.uc-event-block[data-deadline]::before {
  content: '';
  position: absolute;
  inset-inline: 0;
  top: min(var(--uc-deadline-marker), calc(100% - 2px));
  border-block-start: 2px solid var(--md-sys-color-error);
}

.uc-event-block[data-deadline] .uc-event-title {
  position: relative;
  margin: 1px 0 0;
  max-inline-size: 100%;
  padding: 1px 4px;
  border-radius: var(--md-sys-shape-corner-extra-small);
  background: var(--md-sys-color-error-container);
}

.uc-event-block[data-deadline]:focus-visible {
  outline-offset: -2px;
  z-index: 3;
}

${coursePalette.map((_, slot) => `
.uc-event-block[data-course-color="${slot}"] {
  border-inline-start-color: var(--md-sys-color-course-${slot}-accent);
  background: var(--md-sys-color-course-${slot}-container);
  color: var(--md-sys-color-on-course-${slot}-container);
}`).join('')}

.uc-track .uc-event-stack {
  position: absolute;
  z-index: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--md-sys-shape-corner-small);
}

.uc-event-stack .uc-event-block--stacked {
  position: relative;
  flex: 1 1 0;
  min-height: 0;
  border-radius: 0;
}

.uc-event-stack .uc-event-block--stacked + .uc-event-block--stacked {
  box-shadow: inset 0 1px 0 var(--md-sys-color-surface-container-lowest);
}

.uc-event-block[data-stack="compact"] {
  justify-content: center;
  font-size: var(--md-sys-typescale-label-small-size);
}

.uc-event-stack .uc-event-block:focus-visible,
.uc-event-block[data-stack="compact"]:focus-visible {
  outline-offset: -2px;
}

.uc-stack-dialog {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.uc-stack-dialog .uc-event-block {
  min-block-size: 40px;
  padding-block-end: 3px;
}

.uc-event-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.uc-event-meta {
  font-size: var(--md-sys-typescale-label-small-size);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Supporting Pane: Tasks & Keep Notes */
.uc-pane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}

.uc-pane-header h2 {
  margin: 0;
  font-size: var(--md-sys-typescale-title-medium-size);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}

.uc-task-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.uc-task-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--md-sys-color-surface-container-lowest);
  transition: background-color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard);
}

.uc-task-row:hover {
  background: var(--md-sys-color-surface-container-high);
}

.uc-task-check {
  width: 18px;
  height: 18px;
  margin-top: 2px;
  cursor: pointer;
  flex: none;
}

.uc-task-body {
  flex: 1;
  min-width: 0;
}

.uc-task-title-btn {
  appearance: none;
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font: inherit;
  font-weight: 500;
  text-align: start;
  cursor: pointer;
  width: 100%;
  overflow-wrap: anywhere;
}

.uc-task-title-btn[data-done="true"] {
  text-decoration: line-through;
  color: var(--md-sys-color-on-surface-variant);
}

.uc-notes-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
  gap: 8px;
}

.uc-keep-note {
  appearance: none;
  border: 0;
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  padding: 12px;
  text-align: start;
  font: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-shadow: var(--uc-shadow-sm);
  transition:
    background-color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard),
    transform var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard);
}

.uc-keep-note:hover {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
  transform: translateY(-1px);
}

.uc-keep-note-title {
  font-weight: 600;
  font-size: var(--md-sys-typescale-title-small-size);
  overflow-wrap: anywhere;
}

.uc-keep-note-preview {
  font-size: var(--md-sys-typescale-body-small-size);
  color: var(--md-sys-color-on-surface-variant);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

/* ==========================================================================
   View 2: Feed & Recommendations
   ========================================================================== */

.uc-feed-controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.uc-feed-bar-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.uc-feed-filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.uc-feed-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.uc-feed-card {
  background: var(--md-sys-color-surface-container-lowest);
  border-radius: var(--md-sys-shape-corner-large);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: var(--uc-shadow-sm);
  transition:
    background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard),
    box-shadow var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-feed-card:hover {
  box-shadow: var(--uc-shadow-md);
}

.uc-feed-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.uc-feed-card-title {
  margin: 0;
  font-size: var(--md-sys-typescale-title-medium-size);
  line-height: var(--md-sys-typescale-title-medium-lh);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.uc-feed-card-title a {
  color: var(--md-sys-color-primary);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.uc-feed-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  font-size: var(--md-sys-typescale-body-small-size);
  color: var(--md-sys-color-on-surface-variant);
}

.uc-feed-card .uc-badge:is(.uc-badge--primary, .uc-badge--secondary, .uc-badge--neutral, .uc-badge--tertiary) {
  color: var(--md-sys-color-on-surface-variant);
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--md-sys-color-outline-variant);
  white-space: normal;
  overflow-wrap: anywhere;
}

.uc-feed-reason {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--md-sys-color-on-surface-variant);
  font-size: var(--md-sys-typescale-body-small-size);
  align-self: flex-start;
}

.uc-feed-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.uc-pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 12px 16px;
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--md-sys-color-surface-container-low);
}

.uc-pagination-info {
  font-size: var(--md-sys-typescale-body-small-size);
}

.uc-pagination-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.uc-page-btn {
  appearance: none;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-full);
  min-width: 30px;
  height: 30px;
  padding: 0 8px;
  display: inline-grid;
  place-items: center;
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface-variant);
  font: inherit;
  font-size: var(--md-sys-typescale-label-medium-size);
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard),
    border-color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard);
}

.uc-page-btn:hover:not(:disabled):not([aria-current="page"]) {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.uc-page-btn[aria-current="page"] {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-weight: 600;
}

.uc-page-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.uc-page-ellipsis {
  padding: 0 4px;
  color: var(--md-sys-color-on-surface-variant);
  font-size: var(--md-sys-typescale-label-medium-size);
  user-select: none;
}

/* ==========================================================================
   View 3: Campus Services (Shuttle / Grades & Exams / Quick Links)
   ========================================================================== */

.uc-services-page {
  container: services / inline-size;
}

.uc-services-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.uc-services-main,
.uc-services-aside,
.uc-services-links {
  min-width: 0;
}

.uc-services-main {
  display: grid;
  gap: 16px;
}

.uc-services-links {
  grid-column: 1 / -1;
}

@container services (min-width: 840px) {
  .uc-services-grid {
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
  }

  .uc-services-aside {
    display: grid;
    grid-template-rows: minmax(0, 1fr);
    align-self: stretch;
    min-block-size: 420px;
    /* Let the left column size the row, not the length of the exam list. */
    contain: size;
  }

  .uc-services-aside .uc-exams-card {
    block-size: auto;
  }
}

.uc-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}

.uc-section-title {
  margin: 0;
  font-family: var(--md-ref-typeface-brand);
  font-size: var(--md-sys-typescale-title-large-size);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}

.uc-shuttle-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  margin-bottom: 14px;
}

.uc-shuttle-date-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.uc-shuttle-switch-btn {
  appearance: none;
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-full);
  height: 26px;
  padding: 0 10px;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  font: inherit;
  font-size: var(--md-sys-typescale-label-small-size);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard),
    color var(--md-sys-motion-duration-short2) var(--md-sys-motion-easing-standard);
}

.uc-shuttle-switch-btn:hover:not(:disabled) {
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
}

.uc-shuttle-switch-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.uc-shuttle-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  margin-top: 10px;
  font-size: var(--md-sys-typescale-label-small-size);
}

.uc-shuttle-vacation {
  margin-inline-start: auto;
  opacity: 0.85;
}

.uc-shuttle-next-card {
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  padding: 16px 20px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.uc-shuttle-next-time {
  font-family: var(--md-ref-typeface-brand);
  font-size: 1.75rem;
  line-height: 1.1;
  font-weight: 700;
}

.uc-time-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.uc-time-pill {
  padding: 4px 10px;
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--md-sys-color-surface-container);
  color: var(--md-sys-color-on-surface);
  font-size: var(--md-sys-typescale-label-large-size);
  font-weight: 500;
}

.uc-time-pill--past {
  opacity: 0.48;
}

.uc-time-pill--next {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
  font-weight: 700;
}

.uc-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}

.uc-kpi-card {
  background: var(--md-sys-color-surface-container);
  border-radius: var(--md-sys-shape-corner-medium);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.uc-kpi-label {
  font-size: var(--md-sys-typescale-label-medium-size);
  color: var(--md-sys-color-on-surface-variant);
}

.uc-kpi-value {
  font-family: var(--md-ref-typeface-brand);
  font-size: var(--md-sys-typescale-headline-small-size);
  font-weight: 700;
  color: var(--md-sys-color-on-surface);
}

.uc-quick-links {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 7rem), 1fr));
  gap: 8px;
}

.uc-quick-link-card {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  padding: 10px 4px;
  min-inline-size: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  border: 0;
  border-radius: var(--md-sys-shape-corner-medium);
  font: inherit;
  font-size: var(--md-sys-typescale-title-small-size);
  font-weight: 500;
  line-height: var(--md-sys-typescale-title-small-lh);
  text-align: center;
  text-decoration: none;
  overflow-wrap: anywhere;
  cursor: pointer;
  transition: background-color var(--md-sys-motion-duration-short3) var(--md-sys-motion-easing-standard);
}

.uc-quick-mark {
  display: grid;
  place-items: center;
  inline-size: 52px;
  aspect-ratio: 1;
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--uc-l-surface-container-lowest);
  box-shadow: var(--uc-shadow-sm);
}

.uc-quick-mark img {
  display: block;
  object-fit: contain;
  border-radius: var(--md-sys-shape-corner-small);
}

.uc-quick-link-card:is(:hover, :focus-visible, :active) {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 7%, transparent);
  color: var(--uc-theme-action);
  text-decoration: none;
}

.uc-plan-loading {
  width: 100%;
  height: 4px;
  accent-color: var(--md-sys-color-primary);
}

.uc-plan-summary {
  display: grid;
  gap: 8px;
}

.uc-plan-modules {
  display: grid;
  gap: 8px;
  container: plan-modules / inline-size;
}

.uc-plan-module {
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--md-sys-color-surface-container-low);
}

.uc-plan-module > summary {
  padding: 12px;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.uc-plan-module > summary > span {
  margin-inline-start: 8px;
  font-size: var(--md-sys-typescale-body-small-size);
  line-height: 1.5;
}

.uc-plan-requirement {
  font-variant-numeric: tabular-nums;
}

.uc-plan-module > summary > .uc-plan-progress {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin: 4px 0 0;
}

.uc-plan-progress-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.uc-plan-progress-bar {
  inline-size: 96px;
  max-inline-size: 25cqi;
  block-size: 8px;
  accent-color: var(--md-sys-color-primary);
}

.uc-plan-module > summary > .uc-plan-progress-note {
  display: block;
  margin: 4px 0 0;
}

@container plan-modules (max-width: 420px) {
  .uc-plan-progress-item { flex-basis: 100%; }
}

.uc-plan-module-body > .uc-plan-module {
  background: var(--md-sys-color-surface-container-lowest);
}

.uc-plan-module-body {
  display: grid;
  gap: 8px;
  padding: 0 12px 10px;
}

.uc-plan-module-body > p {
  margin: 0;
  overflow-wrap: anywhere;
}

.uc-plan-courses {
  list-style: none;
  margin: 0;
  padding: 0;
}

.uc-plan-courses > li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 12px;
  padding: 8px 0;
  overflow-wrap: anywhere;
}

.uc-plan-courses > li + li {
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

.uc-plan-courses .uc-muted {
  font-size: var(--md-sys-typescale-body-small-size);
}

.uc-exams-card {
  display: flex;
  flex-direction: column;
  block-size: 420px;
}

.uc-exams-card > .uc-section-head {
  flex: none;
}

.uc-exams-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
  min-block-size: 0;
}

.uc-exams-body > .uc-empty-state {
  margin-block: auto;
}

.uc-exams-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 8px;
  flex: 1;
  min-block-size: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding-inline-end: 4px;
  border-radius: var(--md-sys-shape-corner-medium);
}

.uc-exam-item,
.uc-exam-main {
  min-width: 0;
}

.uc-exam-main {
  flex: 1;
  display: grid;
  gap: 3px;
  overflow-wrap: anywhere;
}

.uc-exam-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.uc-exam-title {
  min-width: 0;
  font-size: var(--md-sys-typescale-title-small-size);
}

.uc-exam-meta {
  font-size: var(--md-sys-typescale-body-small-size);
}

.uc-exam-note {
  font-size: var(--md-sys-typescale-label-small-size);
}

.uc-table-wrap {
  overflow-x: auto;
  border-radius: var(--md-sys-shape-corner-medium);
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-lowest);
}

.uc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--md-sys-typescale-body-small-size);
}

.uc-table th,
.uc-table td {
  padding: 9px 12px;
  text-align: start;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.uc-table th {
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
  background: var(--md-sys-color-surface-container-low);
}

.uc-table tr:last-child td {
  border-bottom: 0;
}

/* ==========================================================================
   In-Chat Tool Cards (DSH tool.call.toolview — Gemini Keep Style)
   ========================================================================== */

.uc-card-root {
  margin: 6px 0;
  max-width: 100%;
}

.uc-tool-card {
  background: var(--uc-theme-panel);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: var(--md-sys-shape-corner-large);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  color: var(--md-sys-color-on-surface);
}

.uc-tool-card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.uc-tool-card-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.uc-tool-icon-box {
  width: 32px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  display: grid;
  place-items: center;
  flex: none;
}

.uc-tool-title {
  margin: 0;
  font-size: var(--md-sys-typescale-title-small-size);
  line-height: 1.35;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.uc-tool-sub {
  font-size: var(--md-sys-typescale-body-small-size);
  color: var(--md-sys-color-on-surface-variant);
}

.uc-tool-progress {
  height: 3px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  overflow: hidden;
}

.uc-tool-progress-bar {
  height: 100%;
  width: 42%;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-primary);
}

@media (prefers-reduced-motion: no-preference) {
  .uc-tool-progress-bar {
    animation: uc-indeterminate 1.4s var(--md-sys-motion-easing-standard) infinite;
  }

  .uc-icon-spin {
    animation: uc-spin 1s linear infinite;
  }
}

@keyframes uc-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}

@keyframes uc-spin {
  to { transform: rotate(360deg); }
}

.uc-tool-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.uc-tool-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--md-sys-color-surface-container-lowest);
}

.uc-tool-raw-toggle {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  padding: 2px 0;
  font: inherit;
  font-size: var(--md-sys-typescale-label-medium-size);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  align-self: flex-start;
}

.uc-tool-raw-toggle:hover {
  color: var(--md-sys-color-primary);
}

.uc-tool-raw-toggle svg {
  transition: transform 160ms var(--md-sys-motion-easing-standard);
}

.uc-tool-raw-toggle[aria-expanded="true"] svg {
  transform: rotate(180deg);
}

.uc-tool-raw-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: var(--md-sys-typescale-body-small-size);
  line-height: 1.45;
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.uc-empty-state {
  padding: 28px 16px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  color: var(--md-sys-color-on-surface-variant);
}

.uc-tab-pane[hidden] {
  display: none !important;
}

/* ==========================================================================
   View 4: NotifAI, SafeMarkdown & Campus Identity Profile
   ========================================================================== */

.uc-notifai-status-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 8px 14px;
  border-radius: var(--md-sys-shape-corner-medium);
  background: var(--uc-theme-panel);
  font-size: var(--md-sys-typescale-body-small-size);
  color: var(--md-sys-color-on-surface-variant);
}

.uc-source-picker {
  position: relative;
  display: inline-flex;
}

.uc-source-popover {
  position: absolute;
  top: calc(100% + 6px);
  inset-inline-start: 0;
  z-index: 25;
  width: min(340px, calc(100vw - 32px));
  max-height: 360px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--md-sys-shape-corner-large);
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: var(--uc-shadow-md);
}

.uc-source-popover-list {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 270px;
}

.uc-source-group-label {
  padding: 6px 8px 2px;
  font-size: var(--md-sys-typescale-label-small-size);
  font-weight: 600;
  color: var(--md-sys-color-on-surface-variant);
}

.uc-source-option {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  padding: 6px 10px;
  border-radius: var(--md-sys-shape-corner-small);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  text-align: start;
  font: inherit;
  font-size: var(--md-sys-typescale-body-small-size);
  cursor: pointer;
}

.uc-source-option:hover {
  background: var(--md-sys-color-surface-container-highest);
}

.uc-source-option[aria-selected="true"] {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-weight: 600;
}

.uc-md-prose {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: var(--md-sys-typescale-body-medium-size);
  line-height: 1.6;
  color: var(--md-sys-color-on-surface);
  overflow-wrap: anywhere;
}

.uc-md-prose h1,
.uc-md-prose h2,
.uc-md-prose h3,
.uc-md-prose h4 {
  margin: 6px 0 2px;
  font-family: var(--md-ref-typeface-brand);
  font-weight: 600;
  line-height: 1.35;
}

.uc-md-prose h1 { font-size: var(--md-sys-typescale-title-large-size); }
.uc-md-prose h2 { font-size: var(--md-sys-typescale-title-medium-size); }
.uc-md-prose h3, .uc-md-prose h4 { font-size: var(--md-sys-typescale-title-small-size); }

.uc-md-prose p {
  margin: 0;
}

.uc-md-prose ul,
.uc-md-prose ol {
  margin: 0;
  padding-inline-start: 20px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.uc-md-prose blockquote {
  margin: 0;
  padding: 6px 12px;
  border-inline-start: 3px solid var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-on-surface-variant);
  border-radius: 0 var(--md-sys-shape-corner-small) var(--md-sys-shape-corner-small) 0;
}

.uc-md-prose pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--md-sys-shape-corner-small);
  background: var(--md-sys-color-surface-container-highest);
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: var(--md-sys-typescale-body-small-size);
}

.uc-md-prose code {
  padding: 1px 5px;
  border-radius: var(--md-sys-shape-corner-extra-small);
  background: var(--md-sys-color-surface-container-highest);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 0.9em;
}

.uc-md-prose pre code {
  padding: 0;
  background: transparent;
}

.uc-md-prose hr {
  border: 0;
  height: 1px;
  background: var(--md-sys-color-outline-variant);
  margin: 4px 0;
}

.uc-md-table-wrap {
  overflow-x: auto;
}

.uc-identity-card {
  padding: 12px 14px;
  border-radius: var(--md-sys-shape-corner-medium);
  background: transparent;
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.uc-identity-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}

.uc-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--md-sys-typescale-body-small-size);
}

${agendaStyles}
${feedStyles}
`;

let cachedStyleEl = null;

export function ensureCampusStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (cachedStyleEl && cachedStyleEl.isConnected && cachedStyleEl.parentNode === document.head) {
    return;
  }
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    document.head.append(style);
  }
  if (style.textContent !== material) {
    style.textContent = material;
  }
  cachedStyleEl = style;
}
