package main

type OrtSession interface {
	Run(inputs [][]float32, inputShapes [][]int64, outputSizes []int) ([][]float32, error)
	Close()
}

type OrtBackend interface {
	NewSession(modelBytes []byte, inputNames, outputNames []string) (OrtSession, error)
	Close()
}
