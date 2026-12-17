import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**'],
  },
  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ['packages/*/src/**/*.{ts,tsx,mjs}'],
  })),
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      // SessionDb 等接口通过空接口收窄既有类型，是既有模式。
      '@typescript-eslint/no-empty-object-type': 'off',
      // worker 通过 createRequire 在运行时加载部署侧配置。
      '@typescript-eslint/no-require-imports': 'off',
      // 旧页面中存在 `cond && fn()` 风格表达式，重写超出回归范围。
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
)
