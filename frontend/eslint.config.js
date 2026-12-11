import js from '@eslint/js';
import ts from 'typescript-eslint';
import globals from 'globals';
import hooks from 'eslint-plugin-react-hooks';
export default ts.config({ignores:['dist','test-results','playwright-report']},js.configs.recommended,...ts.configs.recommended,
  {files:['**/*.{ts,tsx}'],plugins:{'react-hooks':hooks},languageOptions:{globals:{...globals.browser,...globals.node}},rules:{'@typescript-eslint/no-explicit-any':'error','react-hooks/rules-of-hooks':'error'}},
  {files:['**/*.js'],languageOptions:{globals:globals.node}});
