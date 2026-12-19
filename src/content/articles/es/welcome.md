---
title: Publicación de novedades con Markdown y RSS
description: Cómo redactar artículos bilingües en Markdown y distribuirlos automáticamente mediante la fuente RSS.
publishDate: 2026-09-01
updatedAt: 2026-09-01
draft: false
author: Equipo Editorial
tags:
  - anuncios
  - guias
---

## Flujo de edición

Los editores redactan páginas y artículos en Markdown o MDX estándar con *metadatos validados*. Cada artículo publicado se prerenderiza como HTML estático y se incluye automáticamente en la fuente RSS.

> La validación del frontmatter detecta títulos, fechas o autores faltantes durante la compilación antes de publicar.

### Formato compatible

- Encabezados desde `h2` hasta `h6` con anclas automáticas para el índice
- Estilos en línea como **negrita**, *cursiva* y `código en línea`
  - Listas anidadas para listas de comprobación paso a paso
- Referencias externas como la [documentación de Astro](https://docs.astro.build/) y enlaces internos a la [página de contacto](/contact)

```ts
export const article = {
  locale: 'es',
  draft: false,
};
```

## Lista de publicación

| Campo | Uso | Obligatorio |
| --- | --- | --- |
| `title` | Titular visible y título en el feed | Sí |
| `publishDate` | Orden cronológico y `pubDate` en RSS | Sí |
| `draft` | Oculta borradores antes de publicar | Opcional |
