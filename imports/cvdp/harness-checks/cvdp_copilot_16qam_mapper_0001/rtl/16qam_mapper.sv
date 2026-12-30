module qam16_mapper_interpolated #(
    parameter integer N = 4,
    parameter integer IN_WIDTH = 4,
    parameter integer OUT_WIDTH = 3
) (
    input wire [(N*IN_WIDTH)-1:0] bits,
    output reg signed [(N+(N/2))*OUT_WIDTH-1:0] I,
    output reg signed [(N+(N/2))*OUT_WIDTH-1:0] Q
);
    integer symbol_index;
    integer output_index;
    reg [IN_WIDTH-1:0] left_symbol, right_symbol;
    reg signed [OUT_WIDTH-1:0] left_i, right_i, left_q, right_q;
    reg signed [OUT_WIDTH:0] interpolant;

    function signed [OUT_WIDTH-1:0] map_level(input [1:0] level);
        begin
            case (level)
                2'b00: map_level = -3;
                2'b01: map_level = -1;
                2'b10: map_level = 1;
                default: map_level = 3;
            endcase
        end
    endfunction

    always @* begin
        for (symbol_index = 0; symbol_index < N/2; symbol_index = symbol_index + 1) begin
            // Packed symbols occupy consecutive MSB-to-LSB positions.
            left_symbol = bits[(N-2*symbol_index)*IN_WIDTH-1 -: IN_WIDTH];
            right_symbol = bits[(N-2*symbol_index-1)*IN_WIDTH-1 -: IN_WIDTH];
            left_i = map_level(left_symbol[IN_WIDTH-1:IN_WIDTH-2]);
            right_i = map_level(right_symbol[IN_WIDTH-1:IN_WIDTH-2]);
            left_q = map_level(left_symbol[1:0]);
            right_q = map_level(right_symbol[1:0]);
            output_index = (N+(N/2)-3*symbol_index)*OUT_WIDTH;
            I[output_index-1 -: OUT_WIDTH] = left_i;
            Q[output_index-1 -: OUT_WIDTH] = left_q;
            interpolant = left_i + right_i;
            I[(output_index-OUT_WIDTH)-1 -: OUT_WIDTH] = interpolant / 2;
            interpolant = left_q + right_q;
            Q[(output_index-OUT_WIDTH)-1 -: OUT_WIDTH] = interpolant / 2;
            I[(output_index-2*OUT_WIDTH)-1 -: OUT_WIDTH] = right_i;
            Q[(output_index-2*OUT_WIDTH)-1 -: OUT_WIDTH] = right_q;
        end
    end
endmodule
