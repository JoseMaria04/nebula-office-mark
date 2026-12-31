export const welcome = (small) => `# Hola, esto es Mark

${small ? "Escribe en Markdown y toca **Leer** para ver el resultado." : "Escribe en Markdown a la izquierda y mira el resultado a la derecha, **mientras tecleas**."} Todo se guarda solo.

## Para empezar

- [x] Abrir Mark
- [ ] ${small ? "Tocar la lupa" : "Pulsar \`Ctrl K\`"} para buscar documentos y comandos
- [ ] Seleccionar texto para darle formato
- [ ] Marcar esta casilla desde la vista previa

> [!TIP]
> ${small ? "La barra de abajo aplica formato al texto seleccionado." : "Cambia de vista con \`Ctrl 1\`, \`Ctrl 2\` y \`Ctrl 3\`. Con \`Ctrl .\` desaparece todo menos el texto."}

## Lo que puedes escribir

Enlaces como https://commonmark.org, ~~texto tachado~~, notas al pie[^1] y fórmulas como $e^{i\\pi} + 1 = 0$, también en su propia línea:

$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$

\`\`\`rust
fn main() {
    let saludo = "Hola desde Rust";
    println!("{saludo}");
}
\`\`\`

| Atajo | Qué hace |
| --- | --- |
| \`Ctrl B\` | Negrita |
| \`Ctrl I\` | Cursiva |
| \`Ctrl F\` | Buscar en el documento |

[^1]: Las notas se numeran solas y aparecen al final.
`;
