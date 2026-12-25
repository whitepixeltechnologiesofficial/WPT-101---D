/**
 * WPT 101 - D Design System
 * Based on Design File v1.0 — single light theme (no dark mode)
 * All colours, spacing, radii, and typography tokens
 */

// ============================================================================
// DESIGN SYSTEM COLOURS — Design File §1.1 (single light theme)
// ============================================================================

export const colors = {
  // Primary brand
  primary: '#2457D6',
  primaryPressed: '#1C45AD',
  primarySoft: '#E8EEFC',
  primaryDisabled: '#B8C6EE',

  // Text
  text: '#1F1F1F',      // All main text (readable on all note colours)
  text2: '#5F6368',     // Second-level text, placeholders, "added by", ticked items

  // Borders & surfaces
  border: '#DADCE0',    // Input and card borders, dividers
  bg: '#F6F7F9',        // Screen background
  surface: '#FFFFFF',   // Top bars, inputs, dialogs, editor

  // Status colours
  danger: '#C5221F',       // Delete, error text, error border
  dangerSoft: '#FDECEA',   // Error banner background
  dangerText: '#8C1D18',   // Error banner text
  success: '#188038',      // "Saved" status text
  warnBg: '#FEF7E0',       // Offline banner background
  warnText: '#7A4F01',     // Offline banner text
  infoText: '#174EA6',     // Info banner text

  // Brand
  brandNavy: '#0B1F44',    // Footer logo area only

  // Overlay
  overlay: 'rgba(0,0,0,0.32)',
  toast: '#202124',
} as const;

// ============================================================================
// NOTE COLOURS — Design File §1.2
// ============================================================================

export const NOTE_COLOURS = [
  { key: 'white' as const, label: 'White', hex: '#FFFFFF' },
  { key: 'yellow' as const, label: 'Yellow', hex: '#FFF4B8' },
  { key: 'green' as const, label: 'Green', hex: '#D9F5D0' },
  { key: 'blue' as const, label: 'Blue', hex: '#D6E9FF' },
  { key: 'pink' as const, label: 'Pink', hex: '#FFD9E6' },
  { key: 'purple' as const, label: 'Purple', hex: '#E8DEFF' },
] as const;

export type NoteColour = typeof NOTE_COLOURS[number]['key'];

export function noteColourHex(colour: NoteColour): string {
  const found = NOTE_COLOURS.find((c) => c.key === colour);
  return found?.hex ?? colors.surface;
}

// ============================================================================
// RADIUS — Design File §1.4
// ============================================================================

export const radius = {
  input: 10,      // Inputs & buttons
  card: 12,       // Cards
  dialog: 16,     // Dialogs
  sheet: 18,      // Bottom sheet top corners
  search: 22,     // Search bar
  fab: 28,        // "+ New" FAB
} as const;

// ============================================================================
// LIMITS — PRD
// ============================================================================

export const LIMITS = {
  title: 100,
  body: 10000,
  item: 100,
  listItems: 100,
  guestItems: 10,
  name: 30,
} as const;

// ============================================================================
// BREAKPOINTS
// ============================================================================

export const WIDE_BREAKPOINT = 900; // px — split view activates here

// ============================================================================
// WEB OUTLINE RESET — Design File: never use default web outline
// ============================================================================

// 'none' is valid on the web but missing from React Native's types
export const noWebOutline = { outlineStyle: 'none' } as unknown as { outlineWidth: number };
