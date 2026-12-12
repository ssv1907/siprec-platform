// tools/audit/module-parser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview JavaScript AST parser (`tools/audit/module-parser.js`) powered by the TypeScript Compiler API.
 * Extracts relative ESM import and re-export declarations, exported symbols (`named` and `default`), and
 * raw/interpolated template literals (with `${...}` expressions normalized to `__EXPR__`) for static SQL auditing.
 */

const ts = require('typescript')

/**
 * Parses a JavaScript source file into an AST and collects its relative imports, exports, and template literals.
 *
 * @param {string} filePath
 * @param {string} sourceCode
 * @returns {{
 *   imports: Array<{ specifier: string, named: string[], hasDefault: boolean }>,
 *   exports: Set<string>,
 *   sqlTemplates: string[]
 * }}
 */
function parseModuleAst(filePath, sourceCode) {
  const sourceFile = ts.createSourceFile(filePath, sourceCode, ts.ScriptTarget.ES2023, true, ts.ScriptKind.JS)

  /** @type {Array<{ specifier: string, named: string[], hasDefault: boolean }>} */
  const imports = []
  /** @type {Set<string>} */
  const exports = new Set()
  /** @type {string[]} */
  const sqlTemplates = []

  /**
   * @param {any} node
   * @returns {boolean}
   */
  function hasExportModifier(node) {
    return Array.isArray(node.modifiers) && node.modifiers.some((/** @type {any} */ m) => m.kind === ts.SyntaxKind.ExportKeyword)
  }

  /**
   * @param {any} node
   * @returns {boolean}
   */
  function hasDefaultModifier(node) {
    return Array.isArray(node.modifiers) && node.modifiers.some((/** @type {any} */ m) => m.kind === ts.SyntaxKind.DefaultKeyword)
  }

  /**
   * Recursively walks AST nodes to extract imports, exports, and template strings.
   *
   * @param {ts.Node} node
   * @returns {void}
   */
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      if (specifier.startsWith('.')) {
        /** @type {string[]} */
        const named = []
        let hasDefault = false

        const clause = node.importClause
        if (clause) {
          if (clause.name) {
            hasDefault = true
          }
          if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const elem of clause.namedBindings.elements) {
              const origName = elem.propertyName ? elem.propertyName.text : elem.name.text
              named.push(origName)
            }
          }
        }

        imports.push({ specifier, named, hasDefault })
      }
    }

    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && hasExportModifier(node)) {
      if (hasDefaultModifier(node)) {
        exports.add('default')
      } else if (node.name) {
        exports.add(node.name.text)
      }
    }

    if (ts.isVariableStatement(node) && hasExportModifier(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          exports.add(decl.name.text)
        }
      }
    }

    if (ts.isExportDeclaration(node)) {
      /** @type {string[]} */
      const reexportNamed = []
      let reexportDefault = false

      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const elem of node.exportClause.elements) {
          exports.add(elem.name.text)
          const origName = elem.propertyName ? elem.propertyName.text : elem.name.text
          if (origName === 'default') {
            reexportDefault = true
          } else {
            reexportNamed.push(origName)
          }
        }
      }

      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text
        if (specifier.startsWith('.')) {
          imports.push({ specifier, named: reexportNamed, hasDefault: reexportDefault })
        }
      }
    }

    if (ts.isExportAssignment(node)) {
      exports.add('default')
    }

    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      sqlTemplates.push(node.text)
    } else if (ts.isTemplateExpression(node)) {
      let combined = node.head.text
      for (const span of node.templateSpans) {
        combined += ' __EXPR__ ' + span.literal.text
      }
      sqlTemplates.push(combined)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return { imports, exports, sqlTemplates }
}

module.exports = { parseModuleAst }
