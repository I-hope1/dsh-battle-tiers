/**
 * 宽容参数解析回归：模型/中间层偶尔把数组/对象参数二次 JSON 编码成字符串
 * （典型：mutations: "[{\"path\":...}]"），harness 的 schema 校验会拒绝。
 *
 * 现在工具 schema 同时接受 array/object 与 JSON 字符串，execute 侧统一用
 * asJsonShape 解析；解析失败仍然 fail-closed，并给出可操作的报错。
 */
import assert from 'node:assert/strict'
import { asJsonShape } from '../src/index.js'

// 数组：原样透传
assert.deepEqual(asJsonShape(['a', 'b'], 'mutations'), ['a', 'b'])

// 数组：JSON 字符串解析（用户报告的真实形态）
assert.deepEqual(
  asJsonShape('[{"find":"a","path":"x.js","replace":"b"}]', 'mutations'),
  [{ find: 'a', path: 'x.js', replace: 'b' }],
)
assert.deepEqual(asJsonShape('["C1","C2"]', 'invariants'), ['C1', 'C2'])

// 对象：原样透传 / JSON 字符串解析
assert.deepEqual(asJsonShape({ FOO: 'bar' }, 'env', 'object'), { FOO: 'bar' })
assert.deepEqual(asJsonShape('{"FOO":"bar"}', 'env', 'object'), { FOO: 'bar' })

// 缺省值
assert.equal(asJsonShape(undefined, 'mutations'), undefined)
assert.equal(asJsonShape(null, 'mutations'), undefined)

// 解析失败：必须 fail-closed 且报错可操作
assert.throws(() => asJsonShape('not-json', 'mutations'), /mutations 必须是数组；收到字符串但无法解析为 JSON/)
assert.throws(() => asJsonShape('{"a":1}', 'mutations'), /mutations 必须是数组/)
assert.throws(() => asJsonShape('[1,2]', 'env', 'object'), /env 必须是对象/)
assert.throws(() => asJsonShape(42, 'mutations'), /mutations 必须是数组（也接受 JSON 字符串）；收到 number/)

console.log('✓ 数组/对象参数接受 JSON 字符串；非法输入 fail-closed')
console.log('\nLENIENT-PARAMS: ALL PASS')
