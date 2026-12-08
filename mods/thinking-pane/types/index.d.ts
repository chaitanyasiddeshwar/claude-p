declare module 'claude-code' {
  interface PluginState {
    // The tail of thinking.log currently shown in the pane.
    'thinking-pane': { text: Shaped<string> }
  }
}
