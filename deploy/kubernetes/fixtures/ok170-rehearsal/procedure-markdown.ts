type Command = { name: string; line: number; shell: string; setup: string[] }

export const fence = /^ {0,3}(`{3,})([^\r\n]*)\r?\n([\s\S]*?)^ {0,3}\1[ \t]*(?=\r?$)/gm

export function bashBlocks(markdown: string) {
  return [...markdown.matchAll(fence)].filter((block) => block[2].trim() === 'bash')
}

export function commands(markdown: string) {
  const setup: string[] = []
  const invocations: Command[] = []
  for (const block of bashBlocks(markdown)) {
    const firstLine = markdown.slice(0, block.index).split('\n').length + 1
    const lines = block[3].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = firstLine + i
      let shell = lines[i].trim()
      while (shell.endsWith('\\') && i + 1 < lines.length) shell += '\n' + lines[++i]
      if (/^(gate|k)\(\)\s*\{/.test(shell)) {
        while (!/(?:^|[;\n])\s*}\s*(?:#.*)?$/.test(shell) && i + 1 < lines.length) {
          shell += '\n' + lines[++i]
        }
        setup.push(shell)
      } else if (/^(export\s|GATE_SCRIPT=)/.test(shell)) {
        setup.push(shell)
      } else {
        // Inventory also calls k inside case arms such as "secrets) k ...".
        const invocation = /^(?:[^\s]+\)\s+)?((gate|k)(?=\s|$)[\s\S]*)$/.exec(shell)
        if (invocation) invocations.push({ name: invocation[2], line, shell: invocation[1], setup: [...setup] })
      }
    }
  }
  return invocations
}
