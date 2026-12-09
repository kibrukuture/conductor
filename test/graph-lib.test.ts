import { describe, expect, test } from "bun:test";
import { alg, Graph } from "@dagrejs/graphlib";

describe("@dagrejs/graphlib", () => {
  test("detects a DAG and orders it", () => {
    const graph = new Graph();
    graph.setNode("n:a");
    graph.setNode("n:b");
    graph.setEdge("n:a", "n:b");

    expect(alg.isAcyclic(graph)).toBe(true);
    expect(alg.topsort(graph).sort()).toEqual(["n:a", "n:b"]);
  });

  test("rejects a cycle", () => {
    const graph = new Graph();
    graph.setNode("n:a");
    graph.setNode("n:b");
    graph.setEdge("n:a", "n:b");
    graph.setEdge("n:b", "n:a");

    expect(alg.isAcyclic(graph)).toBe(false);
  });

  test("prefixed prototype keys are normal nodes", () => {
    const graph = new Graph();
    graph.setNode("n:__proto__");
    graph.setNode("n:constructor");
    graph.setEdge("n:__proto__", "n:constructor");

    expect(alg.isAcyclic(graph)).toBe(true);
    expect(alg.topsort(graph).sort()).toEqual(["n:__proto__", "n:constructor"]);
  });
});
